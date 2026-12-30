import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromePorts } from '../../../src/chrome/ports.js';

const tabId = 7;
const origin = 'https://fixture.test';
const snapshotId = '00000000-0000-4000-8000-000000000001';
const operation = { kind: 'read-tree', origin, snapshotId, filter: 'all' };

function nodes(rootId, buttonId) {
  return [
    {
      nodeId: 'root',
      role: { value: 'RootWebArea' },
      name: { value: 'Fixture' },
      backendDOMNodeId: rootId,
      childIds: ['ignored', 'button', 'virtual', 'outside'],
    },
    { nodeId: 'ignored', ignored: true, childIds: ['button'] },
    {
      nodeId: 'button',
      role: { value: 'button' },
      name: { value: 'Open' },
      value: { value: 3 },
      backendDOMNodeId: buttonId,
      childIds: ['text'],
      properties: [
        { name: 'level', value: { value: 2 } },
        { name: 'checked', value: { value: 'mixed' } },
        { name: 'selected', value: { value: true } },
        { name: 'expanded', value: { value: 'false' } },
        { name: 'focused', value: { value: 'true' } },
        { name: 'pressed', value: { value: 'invalid' } },
        { name: 'ignoredProperty', value: { value: 'test' } },
      ],
    },
    { nodeId: 'text', role: { value: 'StaticText' }, name: { value: 'Open' } },
    { nodeId: 'virtual', role: { value: 'separator' } },
  ];
}

function fixture({ wanted = 'top', subtree, expired, failure } = {}) {
  const calls = [];
  const operations = [];
  const listeners = new Set();
  const targetId = 'oop';
  const sessionId = 'child-session';
  const scopes = { top: [1, 10, 11], local: [2, 20, 21], oop: [3, 30, 31] };
  function emit(method, params, child = false) {
    for (const listener of listeners) listener({ tabId, ...(child && { sessionId }) }, method, params);
  }
  function attachChild() {
    emit('Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId } });
  }
  function contexts(child) {
    const worlds = child ? ['oop'] : ['local', 'top'];
    for (const frameId of worlds) {
      const [id] = scopes[frameId];
      emit('Runtime.executionContextCreated', { context: { id, auxData: { frameId, type: 'isolated' } } }, child);
    }
    emit('Runtime.executionContextCreated', { context: { id: 99, auxData: { type: 'default' } } }, child);
    emit('Runtime.executionContextCreated', { context: { id: 100 } }, child);
  }
  const key = `__ainsepAx_${snapshotId}`;
  const properties = [
    { name: '0', value: { objectId: 'document' } },
    { name: '1', value: { objectId: 'element' } },
    { name: 'length', value: { value: 2 } },
  ];
  const commands = {
    'Target.setAutoAttach'({ autoAttach }, child) {
      if (autoAttach && !child && wanted !== 'local') attachChild();
    },
    'Target.getTargetInfo': () => ({ targetInfo: { targetId } }),
    'Runtime.enable': (_params, child) => contexts(child),
    'Runtime.disable'(_params, child) {
      if (child && failure === 'disable') throw new Error('The frame target closed.');
    },
    'Page.getFrameTree': (_params, child) => ({ frameTree: { frame: { id: child ? 'oop' : 'top' } } }),
    'Accessibility.getFullAXTree'({ frameId }) {
      const [, root, button] = scopes[frameId];
      return { nodes: failure === 'empty' ? [] : nodes(root, button) };
    },
    'DOM.resolveNode': ({ executionContextId }) => ({ object: { objectId: String(executionContextId) } }),
    'Runtime.getProperties'({ objectId }) {
      if (failure === 'read') throw new Error('The document was removed.');
      if (objectId === 'anchors') return { result: properties };
      const present = objectId === String(scopes[wanted]?.[0]);
      return { result: present ? [{ name: key, value: { objectId: 'anchors' } }] : [] };
    },
    'DOM.describeNode'({ objectId }) {
      const [, root, button] = scopes[wanted];
      return { node: { backendNodeId: objectId === 'document' ? root : button } };
    },
  };
  const api = {
    debugger: {
      onDetach: { addListener() {}, removeListener() {} },
      onEvent: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      attach: async () => calls.push(['attach']),
      detach: async () => calls.push(['detach']),
      async sendCommand(target, method, params = {}) {
        calls.push([method, params]);
        return commands[method]?.(params, target.sessionId === sessionId) ?? {};
      },
    },
    scripting: {
      async executeScript({ target, args: [input] }) {
        const [documentId] = target.documentIds;
        operations.push({ documentId, ...input });
        let result = {};
        if (input.kind === 'engine-tree-open' && subtree !== undefined) result = { index: subtree };
        if (input.kind === 'engine-tree-open' && expired) result = { expired };
        if (input.kind === 'engine-tree-facts') {
          result = { facts: input.entries.map(({ index, name, value }) => ({ actionable: index === 1, name, value })) };
        }
        if (input.kind === 'read-tree') result = { title: 'Fixture', entries: input.engineEntries };
        if (input.kind === 'engine-tree-close' && failure === 'read') throw new Error('The original page closed.');
        return [{ documentId, result }];
      },
    },
  };
  const port = createChromePorts(api).browser.readAccessibilityTree;
  return {
    capture: (frameId = 0, extra = {}) =>
      port({ tabId, frameId, documentId: 'exact-doc', origin }, { ...operation, ...extra }),
    calls,
    operations,
  };
}

test('Chrome matches backend nodes to isolated-world anchors and projects engine roles and states', async () => {
  const { capture, calls, operations } = fixture();
  const { entries } = await capture();
  assert.deepEqual(
    operations.map(({ documentId, kind }) => [documentId, kind]),
    [
      ['exact-doc', 'engine-tree-open'],
      ['exact-doc', 'engine-tree-facts'],
      ['exact-doc', 'read-tree'],
      ['exact-doc', 'engine-tree-close'],
    ],
  );
  assert.deepEqual(
    calls.filter(([name]) => name === 'Accessibility.getFullAXTree'),
    [['Accessibility.getFullAXTree', { frameId: 'top' }]],
  );
  assert.equal(entries[0].node.role, 'RootWebArea');
  const action = entries.find(({ node }) => node.role === 'button');
  assert.deepEqual(action, {
    index: 1,
    depth: 1,
    actionable: true,
    node: {
      role: 'button',
      name: 'Open',
      value: 3,
      state: { checked: 'mixed', selected: true, expanded: false, focused: true },
      level: 2,
    },
  });
  assert.ok(entries.some(({ index, node }) => index === undefined && node.role === 'separator'));
  assert.ok(calls.some(([name]) => name === 'Runtime.releaseObjectGroup'));
  assert.equal(calls.at(-1)[0], 'detach');
});

test('Chrome reports an expired refresh of a removed subtree without attaching the debugger', async () => {
  const { capture, calls, operations } = fixture({ expired: true });
  assert.deepEqual(await capture(0, { ref: `${snapshotId}:1`, incremental: true, offset: 0 }), { expired: true });
  assert.equal(operations.length, 1);
  assert.equal(operations[0].incremental, true);
  assert.deepEqual(calls, []);
});

test('Chrome chooses the exact embedded document and handles a subtree by its backend identity', async () => {
  const { capture, calls } = fixture({ wanted: 'local', subtree: 1 });
  const { entries } = await capture(4, { filter: 'interactive', ref: `${snapshotId}:1` });
  assert.deepEqual(
    entries.map(({ node }) => node.role),
    ['button'],
  );
  assert.ok(calls.some(([name, params]) => name === 'Accessibility.getFullAXTree' && params.frameId === 'local'));
  assert.ok(!calls.some(([name]) => name === 'Target.setAutoAttach'));
});

test('Chrome follows a verified child debugger target for a cross-process frame', async () => {
  const { capture, calls } = fixture({ wanted: 'oop' });
  const { entries } = await capture(6);
  assert.equal(entries[0].node.role, 'RootWebArea');
  assert.ok(calls.some(([name, params]) => name === 'Accessibility.getFullAXTree' && params.frameId === 'oop'));
  assert.ok(calls.some(([name, params]) => name === 'Target.setAutoAttach' && params.autoAttach === false));
});

test('Chrome gives back a frame target’s Runtime hold, even when that target has already closed', async () => {
  for (const failure of [undefined, 'disable']) {
    const { capture, calls } = fixture({ wanted: 'oop', failure });
    const { entries } = await capture(6);
    assert.equal(entries[0].node.role, 'RootWebArea');
    // One for the frame target and one for the tab.
    assert.equal(calls.filter(([name]) => name === 'Runtime.disable').length, 2);
  }
});

test('Chrome releases its temporary page and debugger state when the document cannot be read', async () => {
  for (const options of [{ failure: 'empty' }, { wanted: 'absent' }, { failure: 'read' }]) {
    const { capture, calls, operations } = fixture(options);
    await assert.rejects(
      capture(options.wanted === 'absent' ? 3 : 0),
      options.failure === 'read' ? /document was removed/ : /engine accessibility tree is unavailable/,
    );
    assert.equal(operations.at(-1).kind, 'engine-tree-close');
    assert.equal(calls.at(-1)[0], 'detach');
  }
});
