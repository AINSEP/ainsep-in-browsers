import assert from 'node:assert/strict';
import test from 'node:test';
import { childTarget, observationTargets } from '../../../../src/core/controller/scopes.js';
import { childRef, controllerFixture, origin, otherOrigin, owner, tabId } from './fixture.mjs';

test('a tab share covers every active web frame and the blank frames their pages write', () => {
  const main = { documentId: 'root', origin };
  const active = { documentLifecycle: 'active' };
  const root = { ...active, frameId: 0, documentId: 'root', url: `${origin}/start` };
  const inside = (frameId, url, parent = root) => ({
    ...active,
    frameId,
    documentId: `frame ${frameId}`,
    parentFrameId: parent.frameId,
    url,
  });
  const other = inside(1, `${otherOrigin}/widget`);
  const written = inside(3, 'about:srcdoc#top', other);
  const frames = [root, other, inside(2, 'about:blank'), written, inside(4, `${origin}/nested`, written)];
  frames.push(inside(5, `${origin}/frame`), { ...inside(6, otherOrigin), documentLifecycle: 'cached' });
  frames.push(inside(7, 'data:text/plain,fixture'), { ...inside(8, otherOrigin), documentId: undefined });
  const [, ...targets] = frames.map((frame) => childTarget(frames, frame, main));
  assert.deepEqual([targets[5], targets[7]], [undefined, undefined], 'leave out inactive documents');
  assert.deepEqual(
    [targets[6].site, targets[6].origin, targets[6].embedded],
    ['data://', 'null', true],
    'reach a data frame',
  );
  assert.deepEqual(
    targets.slice(0, 5).map(({ url, site, origin: reported, embedded }) => [url, site, reported, embedded]),
    [
      [`${otherOrigin}/widget`, otherOrigin, otherOrigin, true],
      ['about:blank', origin, 'null', true],
      ['about:srcdoc', otherOrigin, 'null', true],
      [`${origin}/nested`, origin, origin, true],
      [`${origin}/frame`, origin, origin, false],
    ],
  );
});

test('an agent reads and acts in a blank frame under the site that wrote it', async (t) => {
  const { browser, child, state, call, approve } = await controllerFixture(t);
  child.url = 'about:srcdoc';
  const geometry = [];
  const permissions = [];
  const read = browser.runInPage;
  browser.hasAccess = async (url) => permissions.push(url.origin) > 0;
  browser.frameGeometry = async (_tab, documentId, operation) => {
    geometry.push([documentId, operation.kind, operation.origin]);
    return operation.kind === 'parent-index' ? { index: 0 } : { x: 11, y: 22 };
  };
  browser.runInPage = async (...request) => {
    const [, documentId, operation] = request;
    if (operation.kind === 'snapshot') return read(...request);
    assert.deepEqual([documentId, operation.origin], ['child', 'null']);
    if (operation.kind === 'inspect') return { label: 'Fixture', role: 'textbox', signature: 'fixture' };
    if (operation.kind === 'pointer-point') return { x: 1, y: 2 };
    return { dispatched: true, observed: 'Fixture' };
  };
  const { frames } = await call('browser_snapshot');
  assert.deepEqual(
    frames.map(({ url }) => url),
    [`${origin}/start`, 'about:srcdoc'],
  );
  const typed = call('browser_type', { ref: childRef, text: 'Fixture' });
  assert.equal((await approve()).origin, origin, 'the review names the site');
  assert.equal((await typed).dispatched, true);
  assert.deepEqual(geometry, [
    ['child', 'parent-index', 'null'],
    ['root', 'owner-point', origin],
  ]);
  assert.deepEqual([...new Set(permissions)], [origin]);
  state.frames = [state.frames[0]];
  await assert.rejects(call('browser_type', { ref: childRef, text: 'Fixture' }), /no longer active/);
});

test('document scopes reject inactive roots and frame scopes recheck navigation and access', async (t) => {
  const { browser, root, child, state, call } = await controllerFixture(t);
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
  state.frames = [root, { ...child, parentDocumentId: 'replaced' }];
  await assert.rejects(verify(), /embedded document changed/, 'reject a frame whose parent document is gone');
  state.frames = [root, child];
  browser.hasAccess = async (url) => url.origin !== otherOrigin;
  await assert.rejects(verify(), /browser does not let AINSEP use this embedded document/, 'recheck site access');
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
      site: main.origin,
      url: main.href,
      embedded: false,
    },
  ]);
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

test('grant scope survives reference refresh, loading and commit', async (t) => {
  const { controller, call, root, tab } = await controllerFixture(t, {}, { newGrantId: () => 'grant-id' });
  const scope = await controller.grantScope(owner, tabId);
  assert.equal(scope.generation, 'grant-id');
  await call('browser_snapshot');
  controller.tabChanged(tabId, { status: 'loading' });
  assert.equal(scope.signal.aborted, false);
  tab.url = root.url = origin + '/next';
  controller.frameChanged({ tabId, frameId: 0, documentId: 'next', url: tab.url });
  assert.equal((await scope.check()).url.href, tab.url);
  assert.equal((await controller.grantScope(owner, tabId)).generation, scope.generation);
});

test('release, close, replacement and disconnect end the exact grant', async (t) => {
  const cases = [
    ['release', (controller) => controller.release(tabId)],
    ['close', (controller) => controller.tabClosed(tabId)],
    ['replacement', (controller) => controller.tabClosed(tabId, tabId + 1)],
    ['disconnect', (controller) => controller.disconnect(owner)],
  ];
  for (const [event, close] of cases) {
    const { controller } = await controllerFixture(t);
    const active = await controller.grantScope(owner, tabId);
    close(controller);
    assert.equal(active.signal.aborted, true, event);
    await assert.rejects(active.check(), /released/);
  }
});

test('transfer creates a new generation for the next owner', async (t) => {
  let generation = 0;
  const other = 'other';
  const { controller, share } = await controllerFixture(t, {}, { newGrantId: () => String(++generation) });
  const active = await controller.grantScope(owner, tabId);
  controller.connect(other, 'Other session');
  await share({ owner: other, panel: other, transfer: true });
  await assert.rejects(active.check(), /released/);
  const next = await controller.grantScope(other, tabId);
  assert.notEqual(next.generation, active.generation);
  assert.equal(next.signal.aborted, false);
});

test('successive regrants preserve the pending teardown barrier', async (t) => {
  const { controller, share } = await controllerFixture(t);
  const first = await controller.grantScope(owner, tabId);
  const cleanup = Promise.withResolvers();
  const dispose = t.mock.fn(() => cleanup.promise);
  first.features.register(dispose);

  await share();
  await share();
  const latest = await controller.grantScope(owner, tabId);
  const create = t.mock.fn(async () => ({ value: 'latest', dispose() {} }));
  const starting = latest.features.start('fixture', { create });
  await Promise.resolve();
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 0);
  cleanup.resolve();
  assert.equal(await starting, 'latest');
  assert.equal(create.mock.callCount(), 1);
});
