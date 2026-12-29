import assert from 'node:assert/strict';
import test from 'node:test';
import { clearPicture, listAttachments, record } from '../../../../src/core/controller/sessions.js';
import { setImmediate } from 'node:timers/promises';
import { childRef, controllerFixture, origin, owner, ref, tabId } from './fixture.mjs';

test('session requests and grant lookup expose only the owning live session', async (t) => {
  const { controller, tab, share, panel } = await controllerFixture(t);
  controller.connect('other', 'Waiting agent');
  const waiting = await controller.call('other', 'browser_request_tab');
  assert.equal(waiting.status, 'waiting_for_user', 'request a sidebar share');
  assert.deepEqual(panel().requests, [{ id: 'other', label: 'Waiting agent' }], 'show the waiting owner');
  assert.equal(panel().active.title, 'fixture.test', 'use the host for an untitled tab');
  tab.title = 'x'.repeat(1_200);
  assert.equal(panel().active.title.length, 1_000, 'bound the displayed title');
  await share({ transfer: true, owner: 'other' });
  assert.deepEqual(panel().requests, [], 'remove a request once its grant is committed');
  assert.deepEqual(
    await controller.call(owner, 'browser_list_tabs'),
    { tabs: [], paused: false },
    'hide another grant',
  );
  controller.disconnect(owner);
  assert.equal(panel().active.owner, 'other', 'retain a different owner’s grant on disconnect');
  controller.disconnect('other');
  assert.equal(panel().active.owner, undefined, 'disconnect releases owned grants');
});

test('any number of sessions connect and an existing client can rename itself', async (t) => {
  const { controller } = await controllerFixture(t);
  for (let index = 1; index <= 30; index++) controller.connect(`session-${index}`, 'Agent');
  controller.connect(owner, 'Renamed sidebar');
  assert.equal(controller.stateFor(owner, { id: tabId, url: origin }).active.ownerLabel, 'Renamed sidebar');
});

test('sharing interrupted by Stop preserves the paused state and refuses the pending share', async (t) => {
  const { controller, browser, panel, share } = await controllerFixture(t);
  const read = browser.hasAccess;
  browser.hasAccess = async (url) => {
    controller.stop();
    return read(url);
  };
  await assert.rejects(
    share(),
    /Ainsep stopped while the share was pending/,
    'compare the stop version before committing',
  );
  assert.equal(panel().paused, true, 'retain Stop');
  assert.equal(panel().active.owner, undefined, 'do not resurrect the released grant');
});

test('session grant rechecks distinguish URL changes, revocation and an in-flight release', async (t) => {
  const { controller, browser, tab, share, call, panel, root } = await controllerFixture(t);
  const before = tab.url;
  await call('browser_snapshot');
  tab.url = 'https://other.test/';
  root.url = tab.url;
  await assert.rejects(share(), /selected tab changed/, 'reject a changed location before committing a manual share');
  await assert.rejects(call('browser_element', { ref }), /Stale/, 'invalidate old refs even before the URL event');
  assert.equal(panel().active.owner, owner, 'keep the existing share at its new origin');
  tab.url = 'about:preferences';
  await assert.rejects(call('browser_list_attachments'), /access was revoked/, 'invalidate a non-web grant');
  assert.equal(panel().active, null);
  tab.url = before;
  await share();
  browser.hasAccess = async () => false;
  await assert.rejects(share(), /browser access was declined/, 'refuse a declined site permission');
  await assert.rejects(call('browser_list_attachments'), /access was revoked/, 'release the grant after revocation');
  browser.hasAccess = async () => true;
  await share();
  const entered = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  browser.hasAccess = async () => {
    entered.resolve();
    return waiting.promise;
  };
  const pending = assert.rejects(
    call('browser_list_attachments'),
    /tab was released/,
    'reject a stale in-flight grant',
  );
  await entered.promise;
  controller.release(tabId);
  waiting.resolve(true);
  await pending;
  await assert.rejects(call('browser_list_attachments'), /not shared/, 'reject subsequent use after release');
});

test('a share uses the tab origin after the permission check', async (t) => {
  const { browser, tab, share, controller, panel } = await controllerFixture(t);
  controller.release(tabId);
  browser.tab = async () => ({ ...tab });
  browser.hasAccess = async () => {
    tab.url = 'https://other.test/arrived';
    controller.tabChanged(tabId, { url: tab.url });
    return true;
  };
  await assert.rejects(share(), /selected tab changed/);
  assert.equal(panel().active.owner, undefined);
});

test('a permission result from the previous page does not release the current share', async (t) => {
  const { browser, tab, call, controller, panel } = await controllerFixture(t);
  browser.tab = async () => ({ ...tab });
  browser.hasAccess = async (url) => {
    if (url.origin !== origin) return true;
    tab.url = 'https://other.test/arrived';
    controller.tabChanged(tabId, { url: tab.url });
    return false;
  };
  await assert.rejects(call('browser_list_attachments'), { failure: { code: 'NAVIGATION_CHANGED', retryable: false } });
  assert.equal(panel().active.owner, owner);
  assert.deepEqual(await call('browser_list_attachments'), { files: [] });
});

test('a navigation that the tab read already reports does not fail the call', async (t) => {
  const { browser, tab, call, controller } = await controllerFixture(t);
  browser.tab = async () => {
    tab.url = 'https://other.test/arrived';
    controller.tabChanged(tabId, { url: tab.url });
    return { ...tab };
  };
  browser.hasAccess = async () => true;
  assert.deepEqual(await call('browser_list_attachments'), { files: [] });
});

test('a stale access denial leaves the replacement tab grant active', async (t) => {
  const { browser, share, call, panel } = await controllerFixture(t);
  const entered = Promise.withResolvers();
  const permission = Promise.withResolvers();
  const hasAccess = browser.hasAccess;
  browser.hasAccess = () => {
    entered.resolve();
    return permission.promise;
  };
  const stale = assert.rejects(
    call('browser_list_attachments'),
    { message: 'The tab left the web or access was revoked. Share it again in AINSEP.' },
    'reject the call whose access check failed',
  );
  await entered.promise;
  browser.hasAccess = hasAccess;
  await share();
  permission.resolve(false);
  await stale;
  assert.equal(panel().active.owner, owner, 'retain the owner of the replacement grant');
  assert.deepEqual(await call('browser_list_attachments'), { files: [] }, 'allow a new call on the replacement grant');
});

test('a provisional non-web URL leaves navigation free to finish without dropping the share', async (t) => {
  const { controller, tab, root, call, panel } = await controllerFixture(t);
  await call('browser_snapshot');
  controller.tabChanged(tabId, { status: 'loading' });
  tab.url = 'about:neterror';
  tab.status = 'loading';
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, []);
  await assert.rejects(call('browser_snapshot'), /page is still changing/);

  tab.url = 'https://other.test/landing';
  tab.status = 'complete';
  root.url = tab.url;
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: tab.url }]);
  assert.equal(panel().active.owner, owner);
  await assert.rejects(call('browser_element', { ref }), /Stale/);
  assert.equal((await call('browser_snapshot')).frames[0].title, 'root');
});

test('a complete provisional about:blank preserves the share until the real page appears', async (t) => {
  const { controller, tab, root, call } = await controllerFixture(t);
  const file = { name: 'notes.txt', mimeType: 'text/plain', data: 'YQ==' };
  await controller.attachFiles(tabId, origin, [file]);
  const attached = await call('browser_list_attachments');
  const href = tab.url;
  Object.assign(tab, { url: 'about:blank', status: 'complete' });
  controller.tabChanged(tabId, { url: tab.url });
  await assert.rejects(call('browser_snapshot'), {
    message: 'The page is still changing. Try again once it loads.',
    failure: { code: 'NAVIGATION_CHANGED', retryable: false },
  });
  root.url = tab.url = href;
  assert.equal((await call('browser_snapshot')).frames[0].title, 'root');
  assert.deepEqual(await call('browser_list_attachments'), attached);
});

test('browser_navigate can leave a shared tab that stays blank', async (t) => {
  const navigate = t.mock.fn(async () => {});
  const { tab, call } = await controllerFixture(t, { browser: { navigate } });
  Object.assign(tab, { url: 'about:blank', status: 'complete' });
  const url = origin + '/next';
  assert.equal((await call('browser_navigate', { url })).dispatched, true);
  assert.deepEqual(navigate.mock.calls[0].arguments, [tabId, url]);
});

test('frame changes keep references to the same documents and skip released tabs', async (t) => {
  const onChange = t.mock.fn();
  const { browser, controller, call, child } = await controllerFixture(t, {}, { onChange });
  await call('browser_snapshot');
  browser.runInPage = async (_id, documentId) => ({ role: 'button', label: documentId });
  controller.frameChanged({ tabId, frameId: child.frameId, documentId: child.documentId });
  assert.equal((await call('browser_element', { ref: childRef })).element.label, child.documentId);

  controller.release(tabId);
  const changeCount = onChange.mock.callCount();
  controller.frameChanged({ tabId, frameId: child.frameId, documentId: child.documentId });
  assert.equal(onChange.mock.callCount(), changeCount, 'ignore frame changes after release');
});

test('tab changes and concurrent sidebar resumes preserve the handoff rules', async (t) => {
  const { controller, browser, call, tab, root, panel } = await controllerFixture(t);
  assert.deepEqual(
    await call('browser_handoff', { action: 'status' }),
    { tabId, status: 'ready' },
    'report a ready tab',
  );
  controller.tabChanged(tabId, { title: 'Same document' });
  assert.equal(panel().active.owner, owner, 'retain the grant on a title change');
  const pending = await call('browser_handoff', { action: 'request', reason: 'manual' });
  assert.equal(pending.status, 'waiting_for_user', 'create the handoff');
  const [handoff] = panel().handoffs;
  assert.deepEqual(
    await call('browser_handoff', { action: 'request', reason: 'manual' }),
    { tabId, status: 'waiting_for_user' },
    'keep the original handoff',
  );
  await assert.rejects(
    controller.resumeHandoff('different', tabId),
    /no longer waiting/,
    'require the exact handoff ID',
  );
  const gate = Promise.withResolvers();
  browser.tab = async () => gate.promise;
  const first = controller.resumeHandoff(handoff.id, tabId);
  const second = assert.rejects(
    controller.resumeHandoff(handoff.id, tabId),
    /already resumed/,
    'reject a second sidebar resume even when both started while waiting',
  );
  gate.resolve(tab);
  assert.deepEqual(await first, { tabId, status: 'ready' }, 'resume once');
  await second;
  browser.tab = async () => tab;
  tab.url = origin + '/another';
  root.url = tab.url;
  controller.tabChanged(tabId, { url: tab.url });
  assert.equal(panel().active.owner, owner, 'retain the grant after same-origin navigation');
  await call('browser_snapshot');
  tab.url = 'https://other.test/';
  root.url = tab.url;
  controller.tabChanged(tabId, { url: tab.url });
  assert.equal(panel().active.owner, owner, 'retain the grant after cross-origin navigation');
  await assert.rejects(call('browser_element', { ref }), /Stale/);
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: tab.url }]);
  tab.url = 'about:blank';
  controller.tabChanged(tabId, { url: 'about:blank' });
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, []);
  tab.url = 'https://other.test/settled';
  root.url = tab.url;
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: tab.url }]);
});

test('attachment access is blocked during handoff and empty picture cleanup is safe', () => {
  assert.throws(
    () => listAttachments({ handoff: {} }),
    /waiting for you to resume/,
    'reject attachments during handoff',
  );
  clearPicture(undefined);
  const state = { picture: {} };
  clearPicture(state);
  assert.equal(state.picture, undefined);
});

test('a handoff takes its turn after a pending tool, and attachments require an array of files', async (t) => {
  const { controller, browser, call, finishReceipt } = await controllerFixture(t);
  await assert.rejects(
    controller.attachFiles(tabId, origin, {}),
    /Provide a list of attachments/,
    'require an actual file selection array',
  );
  const original = browser.runInPage;
  const inspection = Promise.withResolvers();
  browser.runInPage = (id, document, input) => {
    if (input.kind === 'inspect') return inspection.promise;
    if (input.kind === 'act') return { dispatched: true };
    return original(id, document, input);
  };
  await call('browser_snapshot');
  const pending = call('browser_click', { ref });
  await setImmediate();
  const request = call('browser_handoff', { action: 'request', reason: 'manual' });
  inspection.resolve({ role: 'button', label: 'Fixture' });
  await finishReceipt();
  assert.equal((await pending).dispatched, true);
  assert.equal((await request).status, 'waiting_for_user', 'the handoff starts when the call finishes');
});

test('pause and resume gate all new work for an owner and survive repeated control calls', async (t) => {
  const { controller, panel, call } = await controllerFixture(t);
  const task = (action) => controller.call(owner, 'browser_handoff', { args: { action } });
  const other = 'other';
  controller.connect(other, 'Other session');
  assert.deepEqual(await task('pause_task'), { paused: true });
  assert.deepEqual(await task('pause_task'), { paused: true });
  assert.equal(panel().taskPaused, true);
  const first = call('browser_snapshot');
  const second = controller.waitForTask(owner);
  assert.deepEqual(await controller.call(other, 'browser_list_tabs'), { tabs: [], paused: false });
  assert.deepEqual(await task('resume_task'), { paused: false });
  assert.deepEqual(await task('resume_task'), { paused: false });
  assert.equal((await first).tabId, tabId);
  await second;
  assert.equal(panel().taskPaused, undefined);
});

test('waiting for a task respects cancellation, Stop all, and disconnect', async (t) => {
  const { controller } = await controllerFixture(t);
  const task = () => controller.call(owner, 'browser_handoff', { args: { action: 'pause_task' } });
  await task();
  const abort = new AbortController();
  const pending = controller.waitForTask(owner, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(controller.waitForTask(owner, abort.signal), { name: 'AbortError' });
  const stopped = controller.waitForTask(owner);
  controller.stop();
  await assert.rejects(stopped, /The task stopped/);
  await assert.rejects(controller.waitForTask(owner, abort.signal), { name: 'AbortError' });
  await task();
  const disconnected = controller.waitForTask(owner);
  controller.disconnect(owner);
  await assert.rejects(disconnected, /The task stopped/);
});

test('the browser history tool can read persisted sidebar summaries without a tab', async (t) => {
  const items = [{ prompt: 'Read the fixture' }];
  const { controller } = await controllerFixture(t, { taskHistory: { list: async () => items } });
  const args = { action: 'list_tasks' };
  assert.deepEqual(await controller.call(owner, 'browser_history', { args }), {
    tasks: items,
    untrustedPageContent: true,
  });
  const unconfigured = await controllerFixture(t);
  await assert.rejects(unconfigured.controller.call(owner, 'browser_history', { args }), /task history is unavailable/);
});

test('a browser-page update releases the grant and attachments cannot cross origins', async (t) => {
  const { controller, tab, panel } = await controllerFixture(t);
  tab.url = 'https://elsewhere.test/';
  await assert.rejects(controller.attachFiles(tabId, origin, []), /released/);
  controller.tabChanged(tabId, { url: 'chrome://settings' });
  assert.equal(panel().active.owner, undefined);
});

test('panel document revisions change on navigation and reload but not on title updates', async (t) => {
  const { controller, panel, root } = await controllerFixture(t);
  const revision = () => panel().active.documentRevision;
  const first = revision();
  controller.tabChanged(tabId, { title: 'Same page' });
  assert.equal(revision(), first);
  controller.tabChanged(tabId, { url: origin + '/another' });
  const next = revision();
  assert.notEqual(first, next);
  controller.frameChanged({ tabId, ...root });
  assert.notEqual(revision(), next);
});

test('Activity records keep the hostname without retaining the tab URL', () => {
  const activity = [];
  const context = { activity, now: () => 1, onChange() {} };
  record(context, 'activityClick', { origin: 'https://fixture.test:8080/report?filter=private' });
  assert.deepEqual(activity[0], { at: 1, site: 'fixture.test', copy: { key: 'activityClick', values: {} } });
  record(context, 'activityReadClipboard');
  assert.equal(activity[0].site, undefined);
});

test('releasing a shared tab records its site as the object of the Activity sentence', async (t) => {
  const { call, panel } = await controllerFixture(t);
  assert.deepEqual(await call('browser_release_tab', { tabId }), { released: true });
  const [released, shared] = panel().activity;
  assert.equal(released.site, 'fixture.test');
  assert.deepEqual(released.copy, { key: 'activityTabReleased', values: { origin: 'fixture.test' } });
  assert.equal(shared.site, 'fixture.test');
  assert.equal(shared.copy.values.origin, shared.site);
});

test('an Activity sentence uses the supplied origin when it has no web hostname', () => {
  const activity = [];
  const context = { activity, now: () => 1, onChange() {} };
  for (const origin of ['file:', 'about:blank', 'fixture.test', undefined]) {
    record(context, 'activityTabReleased', { origin });
    assert.deepEqual(activity[0], {
      at: 1,
      copy: { key: 'activityTabReleased', values: { origin: origin ?? '' } },
    });
  }
});
