import assert from 'node:assert/strict';
import { waitForPage } from './helpers.mjs';

async function visit(session, path) {
  const tab = await session.openFixture();
  const url = session.fixture.url(path);
  await session.mcp.call('browser_navigate', { tabId: tab.tabId, url });
  await waitForPage({ page: tab.page, waitFor: session.waitFor }, url);
  return tab;
}

async function readWholePage(mcp, tabId) {
  const pages = [];
  let cursor;
  do {
    const result = await mcp.call('browser_read_page', { tabId, ...(cursor && { cursor }) });
    pages.push(result);
    cursor = result.nextCursor;
  } while (cursor);
  return JSON.stringify(pages);
}

async function findControls(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/parity');
  const result = await readWholePage(mcp, tabId);
  for (const text of ['Shadow action', 'Local frame action', 'Outside frame action'])
    assert.ok(result.includes(text), text);
  const framed = await mcp.call('browser_find', { tabId, query: 'Outside frame action' });
  assert.ok(framed.best.frameId > 0);
  const framedArgs = { tabId, frameId: framed.best.frameId };
  const scoped = await mcp.call('browser_read_page', { ...framedArgs, filter: 'interactive', depth: 1 });
  assert.equal(scoped.tree[0].name, 'Outside frame action');
  const element = await mcp.call('browser_element', { tabId, ref: framed.best.ref });
  assert.equal(element.element.label, 'Outside frame action');
  const repeated = await mcp.call('browser_find', { tabId, query: 'sign in button' });
  assert.equal(repeated.matches.filter(({ ref }) => ref).length, 2);
  assert.equal(repeated.best, undefined);
  const match = await mcp.call('browser_find', { tabId, query: 'Find the shipping sign in button' });
  assert.equal(match.best.name, 'Log in');
  const { ref } = match.best;
  await page.evaluate("document.querySelectorAll('section button')[1].textContent = 'Continue'");
  assert.equal((await mcp.call('browser_element', { tabId, ref })).element.label, 'Continue');
  await mcp.call('browser_navigate', { tabId, url: session.fixture.url('/next') });
  await waitForPage({ page, waitFor: session.waitFor }, session.fixture.url('/next'));
  assert.equal((await mcp.callRaw('browser_element', { tabId, ref })).isError, true);
}

const fields = [
  { label: 'Contact name', value: 'Fixture User' },
  { label: 'Notes', value: 'Fixture notes' },
  { label: 'Delivery', value: 'Express' },
  { label: 'Plan', value: 'Plus' },
  { label: 'Updates', value: true },
  { label: 'Summary', value: 'Fixture summary' },
  { label: 'Date', value: '2027-01-20' },
  { label: 'Volume', value: 42 },
  { label: 'Password', value: 'must remain empty' },
];

async function fillControls(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/parity');
  const result = await mcp.call('browser_form_fill', { tabId, fields });
  assert.equal(result.complete, false);
  assert.ok(result.entries.slice(0, -1).every(({ verified }) => verified));
  assert.match(result.entries.at(-1).error, /manually/);
  const values =
    await page.evaluate(`[document.querySelector('[name=contact]').value, document.querySelector('textarea').value,
    document.querySelector('select').value, document.querySelector('[name=tier]:checked').value,
    document.querySelector('input[type=checkbox]').checked, document.querySelector('[contenteditable]').textContent,
    document.querySelector('input[type=date]').value, document.querySelector('input[type=range]').value,
    document.querySelector('input[type=password]').value]`);
  assert.deepEqual(values, [
    'Fixture User',
    'Fixture notes',
    'fast',
    'plus',
    true,
    'Fixture summary',
    '2027-01-20',
    '42',
    '',
  ]);
}

async function waitAndBatch(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/parity');
  const { best } = await mcp.call('browser_find', { tabId, query: 'Updates checkbox' });
  const { ref } = best;
  await page.evaluate("document.querySelector('input[type=checkbox]').checked = true");
  const condition = await mcp.call('browser_wait', { tabId, ref, until: 'checked' });
  assert.equal(condition.conditionMet, true);
  const steps = [
    { name: 'browser_element', arguments: { tabId, ref: '00000000-0000-0000-0000-000000000000:1' } },
    { name: 'browser_element', arguments: { tabId, ref } },
  ];
  const continued = await mcp.call('browser_batch', { steps, continueOnError: true });
  assert.equal(continued.complete, false);
  assert.match(continued.entries[0].error, /Stale/);
  assert.equal(continued.entries[1].result.element.checked, true);
  const stopped = await mcp.call('browser_batch', { steps });
  assert.equal(stopped.complete, false);
  assert.equal(stopped.failedTool, steps[0].name);
  assert.match(stopped.error, /Stale or unknown element reference/);
  assert.deepEqual(stopped.entries, []);
  await page.evaluate(
    "void (window.requestDone = false, fetch('/delayed').then(() => { window.requestDone = true; }))",
  );
  const idle = await mcp.call('browser_wait', { tabId, until: 'network_idle' });
  assert.equal(idle.conditionMet, true);
  assert.equal(await page.evaluate('window.requestDone'), true);
  await page.evaluate("void setTimeout(() => history.pushState(null, '', '/parity?changed'), 150)");
  const url = session.fixture.url('/parity');
  assert.equal((await mcp.call('browser_wait', { tabId, until: 'url_changed', url })).conditionMet, true);
}

async function sampleDiagnostics(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/parity');
  await page.evaluate(`void setInterval(() => {
    console.warn('Fixture diagnostic event');
    void fetch('/local-frame');
  }, 120)`);
  const receipt = await mcp.call('browser_diagnostics', { tabId, detail: true });
  assert.ok(receipt.console.levels.warning > 0, JSON.stringify(receipt.console));
  assert.ok(receipt.network.requests > 0, JSON.stringify(receipt.network));
  assert.ok(receipt.detail.network.some(({ status }) => status === 200));
  assert.doesNotMatch(JSON.stringify(receipt), /Fixture diagnostic event|local-frame/);
}

async function respondToDialogs(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/dialogs');
  const dialog = (action, text) => mcp.call('browser_dialog', { tabId, action, ...(text && { text }) });
  if (session.browser === 'firefox') {
    assert.ok(!mcp.tools.some(({ name }) => name === 'browser_dialog'));
    const response = await mcp.callRaw('browser_dialog', { tabId, action: 'watch' });
    assert.match(response.content[0].text, /Handle native JavaScript dialogs in the browser/);
    return;
  }
  assert.equal((await dialog('watch')).watching, true);
  for (const [type, action, text] of [
    ['alert', 'accept'],
    ['confirm', 'dismiss'],
    ['prompt', 'accept', 'Fixture response'],
  ]) {
    const { best } = await mcp.call('browser_find', { tabId, query: `Open ${type}` });
    const clicked = await mcp.call('browser_click', { tabId, ref: best.ref });
    assert.equal(clicked.requiresDialog, true);
    const { dialog: pending } = await dialog('status');
    assert.equal(pending.type, type);
    assert.equal(pending.message, `Fixture ${type}`);
    assert.equal((await dialog(action, text)).accepted, action === 'accept');
  }
  assert.equal(await page.evaluate("document.querySelector('output').value"), 'Fixture response');
  await dismissBeforeUnload(session, { page, dialog });
  await dialog('stop');
}

async function dismissBeforeUnload(session, { page, dialog }) {
  await page.click('#beforeunload');
  await page.evaluate("void setTimeout(() => location.assign('/next'), 0)");
  const pending = await session.waitFor(async () => (await dialog('status')).dialog, 'a beforeunload dialog');
  assert.equal(pending.type, 'beforeunload');
  assert.equal((await dialog('dismiss')).accepted, false);
  assert.equal(await page.evaluate('location.pathname'), '/dialogs');
}

export const parity = [
  { id: 'find', title: 'Read frames and shadow DOM and rank repeated controls', run: findControls },
  { id: 'form-fill', title: 'Fill typed form fields and preserve manual entry', run: fillControls },
  { id: 'wait-and-batch', title: 'Wait for browser conditions and collect batch outcomes', run: waitAndBatch },
  { id: 'diagnostics', title: 'Sample redacted console and network activity', run: sampleDiagnostics },
  { id: 'dialogs', title: 'Read and respond to dialogs where the browser exposes them', run: respondToDialogs },
].map((scenario) => ({ ...scenario, browsers: ['chrome', 'firefox'], dpr: [1] }));
