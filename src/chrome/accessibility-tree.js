import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { projectEngineTree } from '../core/page/engine-tree.js';
import { accessibilityEntries } from './accessibility-nodes.js';
import { withDebugger } from './debugger-lease.js';

const unavailable = () =>
  new BrowserToolError(
    'The browser engine accessibility tree is unavailable for this document.',
    toolFailures.unsupportedCapability,
  );

async function ownProperties(send, objectId) {
  const { result } = await send('Runtime.getProperties', { objectId, ownProperties: true });
  return result;
}

async function documentAnchors(send, { backendNodeId, executionContextId, key }) {
  const { object } = await send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup: key });
  const props = await ownProperties(send, object.objectId);
  const anchor = props.find(({ name }) => name === key)?.value?.objectId;
  if (anchor) return ownProperties(send, anchor);
}

async function describeAnchors(send, properties) {
  const anchors = new Map();
  // Batch read-only descriptor calls so large documents do not fill the debugger command queue.
  const batchSize = 64;
  for (let at = 0; at < properties.length; at += batchSize) {
    const batch = properties.slice(at, at + batchSize);
    await Promise.all(
      batch.map(async ({ name, value }) => {
        if (!value?.objectId) return;
        const { node } = await send('DOM.describeNode', { objectId: value.objectId });
        anchors.set(node.backendNodeId, Number(name));
      }),
    );
  }
  return anchors;
}

async function readWorld(send, { id, frameId, key }) {
  const { nodes } = await send('Accessibility.getFullAXTree', { frameId });
  const backendNodeId = nodes[0]?.backendDOMNodeId;
  if (!backendNodeId) return undefined;
  try {
    const props = await documentAnchors(send, { backendNodeId, executionContextId: id, key });
    if (props) return accessibilityEntries(nodes, await describeAnchors(send, props));
  } finally {
    // A shared debugger attachment can outlive this read, so release its temporary remote DOM objects.
    await send('Runtime.releaseObjectGroup', { objectGroup: key });
  }
}

async function readTarget({ send, runtime, contexts }, { key, main }) {
  await runtime.ready;
  const { frameTree } = await send('Page.getFrameTree');
  const root = frameTree.frame.id;
  for (const { id, auxData } of contexts.isolatedWorlds()) {
    const { frameId } = auxData;
    if (main && frameId !== root) continue;
    const entries = await readWorld(send, { id, frameId, key });
    if (entries) return entries;
  }
}

async function readChildren(lease, key) {
  const targets = new Set();
  const watch = lease.watchTargets(['iframe'], (target) => {
    targets.add(target);
    return () => targets.delete(target);
  });
  await watch.ready;
  await lease.settleTargets();
  for (const { send, domains } of targets) {
    // The lease releases only the holds it took on the tab, so give back each frame target's hold here.
    const runtime = domains.hold('Runtime');
    try {
      const target = { send, runtime, contexts: domains.contextRegistry };
      const entries = await readTarget(target, { key, main: false });
      if (entries) return entries;
    } finally {
      // Navigation can end a frame target before this cleanup command reaches it.
      await runtime.release().catch(() => {});
    }
  }
}

async function captureAccessibility(api, { tabId, frameId, signal, key }) {
  const main = frameId === 0;
  return withDebugger(api, { tabId, signal, kind: 'operation' }, async (lease) => {
    const { send, acquireDomain, contexts } = lease;
    const entries = await readTarget({ send, runtime: acquireDomain('Runtime'), contexts }, { key, main });
    return entries ?? (main ? undefined : await readChildren(lease, key));
  });
}

export async function readAccessibilityTree(api, scope, { runInPage, operation }) {
  const { tabId, documentId, origin } = scope;
  const { snapshotId, ref, filter, depth } = operation;
  const key = `__ainsepAx_${snapshotId}`;
  const run = (kind, args = {}) => runInPage(tabId, documentId, { kind, key, origin, ...args });
  const { index, expired } = await run('engine-tree-open', { ref, incremental: operation.incremental });
  // A refresh of a removed subtree reports an expired baseline, as the DOM source does.
  if (expired) return { expired };
  try {
    const captured = await captureAccessibility(api, { ...scope, key });
    if (!captured) throw unavailable();
    const entries = captured.map(({ index, node: { name, value } }) => ({ index, name, value }));
    const { facts } = await run('engine-tree-facts', { entries });
    const engineEntries = projectEngineTree(captured, facts, { index, filter, depth });
    return await run('read-tree', { ...operation, engineEntries });
  } finally {
    // Navigation can remove the original isolated world and its temporary anchor array before cleanup.
    await run('engine-tree-close').catch(() => {});
  }
}
