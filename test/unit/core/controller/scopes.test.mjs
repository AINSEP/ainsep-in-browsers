import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedFrame, observationTargets } from '../../../../src/core/controller/scopes.js';
import { controllerFixture, origin, otherOrigin, owner, tabId } from './fixture.mjs';

test('embedded listing requires a current root and filters inactive, anonymous and same-origin frames', async (t) => {
  const { controller, browser, child, root, state, share } = await controllerFixture(t);
  state.frames = [
    { ...child, frameId: 9, documentId: undefined },
    { ...child, frameId: 10, documentId: 'cached', documentLifecycle: 'cached' },
    root,
    { ...child, frameId: 11, documentId: 'local', url: origin + '/same' },
    { ...child, frameId: 12, documentId: 'non-web', url: 'about:blank' },
    child,
  ];
  const [grant] = await controller.embeddedFrames(tabId);
  assert.equal(grant.documentId, child.documentId, 'list the eligible cross-origin frame');
  assert.equal((await controller.embeddedFrames(tabId)).length, 1, 'exclude invalid and same-origin candidates');
  const read = browser.frames;
  let reads = 0;
  browser.frames = () => (++reads === 3 ? undefined : read());
  assert.deepEqual(await controller.embeddedFrames(tabId), [], 'drop a listing if the root disappears during lookup');
  reads = 0;
  browser.frames = async () => {
    if (++reads === 3) await share();
    return read();
  };
  assert.deepEqual(await controller.embeddedFrames(tabId), [], 'drop a listing from a superseded grant');
  controller.release(tabId);
  assert.deepEqual(await controller.embeddedFrames(tabId), [], 'skip frame discovery for an unshared tab');
  await assert.rejects(
    controller.shareEmbedded({ ...grant, tabId, owner, enabled: true }),
    { name: 'TabNotSharedError', message: 'This tab is not shared with your session.' },
    'require a tab grant before granting an embedded frame',
  );
});

test('embedded shares reject stale roots, invalid origins, and replacement while permission is pending', async (t) => {
  const { controller, browser, child, share } = await controllerFixture(t);
  const [frame] = await controller.embeddedFrames(tabId);
  const grant = { ...frame, tabId, owner, enabled: true };
  await assert.rejects(
    controller.shareEmbedded({ ...grant, rootDocumentId: 'old' }),
    /main page changed/,
    'require the selected main document',
  );
  const oldUrl = child.url;
  for (const url of ['about:blank', 'https://other.test/', origin + '/same']) {
    child.url = url;
    const candidate = url.startsWith(origin) ? { ...grant, origin } : grant;
    await assert.rejects(
      controller.shareEmbedded(candidate),
      /embedded frame changed/,
      'require the selected web origin to be a distinct embedded origin',
    );
  }
  child.url = oldUrl;
  const read = browser.frames;
  let reads = 0;
  browser.frames = () => (++reads === 3 ? undefined : read());
  await assert.rejects(controller.shareEmbedded(grant), /embedded frame changed/, 'reject a vanished frame list');
  browser.frames = read;
  for (const replacement of ['stop', 'share']) {
    const permission = Promise.withResolvers();
    const checking = Promise.withResolvers();
    browser.hasAccess = async (url) => {
      if (url.origin !== otherOrigin) return true;
      checking.resolve();
      return permission.promise;
    };
    const sharing = assert.rejects(
      controller.shareEmbedded(grant),
      /page or session changed before sharing/,
      'reject permission granted against an invalidated session',
    );
    await checking.promise;
    if (replacement === 'stop') controller.stop();
    else await share();
    permission.resolve(true);
    await sharing;
    await share();
  }
  assert.equal((await controller.embeddedFrames(tabId))[0].shared, false, 'do not carry forward an interrupted grant');
});

test('frame authorization checks active documents, root identity, origin and frame ID', () => {
  const root = { documentId: 'root' };
  const child = { frameId: 2, documentId: 'child', url: otherOrigin, documentLifecycle: 'active' };
  const embeds = new Map();
  const state = { embeds, origin };
  assert.equal(allowedFrame(state, { ...child, url: 'about:blank' }, root), false, 'block non-web frames');
  assert.equal(allowedFrame(state, { ...child, documentLifecycle: 'cached' }, root), false, 'block inactive frames');
  assert.equal(allowedFrame(state, { ...child, url: origin }, root), true, 'allow active same-origin frames');
  assert.equal(Boolean(allowedFrame(state, child, root)), false, 'require an embedded grant for a different origin');
  const grant = { rootDocumentId: root.documentId, origin: otherOrigin, frameId: child.frameId };
  for (const mismatch of [{ rootDocumentId: 'old' }, { origin }, { frameId: 4 }]) {
    embeds.set(child.documentId, { ...grant, ...mismatch });
    assert.equal(allowedFrame(state, child, root), false, 'bind the embedded grant to each identity attribute');
  }
  embeds.set(child.documentId, grant);
  assert.equal(allowedFrame(state, child, root), true, 'allow an exact matching grant');
});

test('document scopes reject inactive roots and frame scopes recheck navigation and access', async (t) => {
  const { controller, browser, root, child, state, call } = await controllerFixture(t);
  const [frame] = await controller.embeddedFrames(tabId);
  await controller.shareEmbedded({ ...frame, tabId, owner, enabled: true });
  const metrics = () => call('browser_page_metrics');
  for (const frames of [undefined, [child], [{ ...root, documentId: '' }], [{ ...root, url: origin + '/elsewhere' }]]) {
    state.frames = frames;
    await assert.rejects(metrics(), /page is still changing/, 'require an active root for every document scope');
  }
  state.frames = [root, child];
  const verify = () => call('browser_verify', { condition: 'text_present', query: 'Fixture', frameId: child.frameId });
  const read = browser.frames;
  for (const [emptyAt, error] of [
    [2, /page or session changed/],
    [3, /no longer active/],
    [5, /embedded document changed/],
  ]) {
    let reads = 0;
    browser.frames = () => (++reads === emptyAt ? undefined : read());
    await assert.rejects(verify(), error, 'abort when an expected document list vanishes mid-check');
  }
  let reads = 0;
  browser.frames = () => (++reads === 5 ? [{ ...child, url: 'https://navigated.test/' }, root] : read());
  await assert.rejects(verify(), /embedded document changed/, 'reject a leaf that changed origin between checks');
  browser.frames = read;
  browser.hasAccess = async (url) => url.origin !== otherOrigin;
  await assert.rejects(verify(), /Share the embedded document and its parent frames/, 'recheck embedded permission');
});

test('visual scope survives refreshed refs but rejects replacement, location and frame identity changes', async (t) => {
  const { controller, browser, state, root, child, tab, share, call } = await controllerFixture(t);
  await assert.rejects(controller.visualScope(tabId + 1), /Share this tab before recording/, 'require a shared tab');
  const scope = await controller.visualScope(tabId);
  await call('browser_snapshot');
  await scope.check();
  assert.equal(scope.documentId, root.documentId, 'keep the recorded document across fresh refs');
  for (const frames of [
    undefined,
    [child],
    [{ ...root, documentLifecycle: 'cached' }],
    [{ ...root, documentId: 'new' }],
    [{ ...root, url: origin + '/new' }],
  ]) {
    state.frames = frames;
    await assert.rejects(scope.check(), /recorded tab navigated or was released/, 'reject a changed recorded frame');
  }
  tab.url = origin + '/new';
  state.frames = [{ ...root, url: tab.url }];
  await assert.rejects(scope.check(), /recorded tab navigated or was released/, 'reject a changed tab URL');
  tab.url = root.url;
  state.frames = [root];

  const read = browser.frames;
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  browser.frames = async () => {
    entered.resolve();
    await gate.promise;
    return read();
  };
  const checking = assert.rejects(
    scope.check(),
    /recorded tab navigated or was released/,
    'reject recording if the grant is replaced during frame discovery',
  );
  await entered.promise;
  await share();
  gate.resolve();
  await checking;
  await assert.rejects(
    scope.check(),
    /recorded tab navigated or was released/,
    'reject a superseded grant on later checks',
  );
  assert.equal(controller.stateFor(owner, tab).active.owner, owner, 'retain the replacement share');
});

test('observation can synthesize the shared root when the browser returns no frame list', async () => {
  const browser = { frames: async () => null };
  const main = { tabId: 7, documentId: 'root', origin: 'https://fixture.test', href: 'https://fixture.test/start' };
  assert.deepEqual(await observationTargets(browser, main), [
    {
      documentId: 'root',
      frameId: 0,
      origin: main.origin,
      url: main.href,
      embedded: false,
    },
  ]);
});

test('only the tab owner can share an embedded frame', async (t) => {
  const { controller } = await controllerFixture(t);
  controller.connect('other-panel', 'Second sidebar');
  const [frame] = await controller.embeddedFrames(tabId);
  await assert.rejects(controller.shareEmbedded({ ...frame, tabId, owner: 'other-panel', enabled: true }), {
    name: 'TabNotSharedError',
    message: 'This tab is not shared with your session.',
  });
  assert.equal((await controller.embeddedFrames(tabId))[0].shared, false);
});

test('only the tab owner can release an embedded frame', async (t) => {
  const { controller } = await controllerFixture(t);
  controller.connect('other-panel', 'Second sidebar');
  const [frame] = await controller.embeddedFrames(tabId);
  await controller.shareEmbedded({ ...frame, tabId, owner, enabled: true });
  await assert.rejects(controller.shareEmbedded({ ...frame, tabId, owner: 'other-panel', enabled: false }), {
    name: 'TabNotSharedError',
    message: 'This tab is not shared with your session.',
  });
  assert.equal((await controller.embeddedFrames(tabId))[0].shared, true);
});

test('sidebar authority requires a connected session and falls back to ownership without document identity', async (t) => {
  const { controller, share } = await controllerFixture(t);
  const documentId = 'sidebar-document';
  await share({ panelDocumentId: documentId });
  const [frame] = await controller.embeddedFrames(tabId);
  const grant = { ...frame, tabId, enabled: true };
  await assert.rejects(controller.shareEmbeddedFromPanel(grant, { owner: 'disconnected', documentId }), {
    name: 'TabNotSharedError',
  });
  assert.equal((await controller.embeddedFrames(tabId))[0].shared, false);
  await controller.shareEmbeddedFromPanel(grant, { owner });
  assert.equal((await controller.embeddedFrames(tabId))[0].shared, true);
  controller.release(tabId);
  await assert.rejects(controller.shareEmbeddedFromPanel(grant, { owner, documentId }), {
    name: 'TabNotSharedError',
  });
});

const reference = '00000000-0000-4000-8000-000000000001:1';
for (const [name, args] of [
  ['browser_find', { query: 'Fixture' }],
  ['browser_element', { ref: reference }],
  ['browser_extract', { ref: reference, fields: [{ name: 'text', kind: 'text' }] }],
  ['browser_verify', { ref: reference, condition: 'checked' }],
  ['browser_wait', { ref: reference }],
  ['browser_fill_form', { fields: [{ ref: reference, kind: 'text', text: 'Fixture' }] }],
  ['browser_form_fill', { fields: [{ ref: reference, value: 'Fixture' }] }],
]) {
  test(`${name} reports a tab released after scope validation`, async (t) => {
    const { controller, browser, state, call } = await controllerFixture(t);
    let reads = 0;
    browser.frames = () => {
      const frames = Promise.resolve(state.frames);
      // Interleave release after the scope's last frame check has captured the current grant.
      if (++reads === 2) frames.then(() => queueMicrotask(() => controller.release(tabId)));
      return frames;
    };
    await assert.rejects(call(name, args), { name: 'TabReleasedError', message: 'The tab was released.' }, name);
    assert.deepEqual(state.reads, [], 'do not probe the page after its share was released');
  });
}
