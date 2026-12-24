import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedFrame, observationTargets } from '../../../../src/core/controller/scopes.js';
import { controllerFixture, origin, otherOrigin, owner, tabId } from './fixture.mjs';

test('a tab share covers every active web frame', () => {
  const child = { url: otherOrigin, documentLifecycle: 'active' };
  assert.equal(allowedFrame(child), true, 'another site needs no share of its own');
  assert.equal(allowedFrame({ ...child, url: 'about:blank' }), false, 'leave out frames without a web address');
  assert.equal(allowedFrame({ ...child, documentLifecycle: 'cached' }), false, 'leave out inactive frames');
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
