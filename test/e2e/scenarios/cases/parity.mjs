import assert from 'node:assert/strict';
import { assertOutcome, assertToolError, waitForPage } from './helpers.mjs';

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
  const framed = await assertOutcome(
    mcp,
    { name: 'browser_find', args: { tabId, query: 'Outside frame action' } },
    ({ best }) => {
      assert.ok(best.frameId > 0);
      assert.equal(best.name, 'Outside frame action');
    },
  );
  const framedArgs = { tabId, frameId: framed.best.frameId };
  await assertOutcome(
    mcp,
    { name: 'browser_read_page', args: { ...framedArgs, filter: 'interactive', depth: 1 } },
    ({ tree }) => assert.equal(tree[0].name, 'Outside frame action'),
  );
  await assertOutcome(mcp, { name: 'browser_element', args: { tabId, ref: framed.best.ref } }, ({ element }) =>
    assert.equal(element.label, 'Outside frame action'),
  );
  const repeated = await mcp.call('browser_find', { tabId, query: 'sign in button' });
  assert.equal(repeated.matches.filter(({ ref }) => ref).length, 2);
  assert.equal(repeated.best, undefined);
  const pattern = await mcp.call('browser_find', { tabId, pattern: 'Log\\s+in' });
  assert.equal(pattern.matches.filter(({ ref }) => ref).length, 2);
  for (const heading of ['Billing', 'Shipping'])
    assert.ok(
      pattern.matches.some(({ context }) => context.includes(heading)),
      heading,
    );
  const framedPattern = await mcp.call('browser_find', { tabId, ref: framed.best.ref, pattern: 'Outside' });
  assert.ok(framedPattern.matches.some(({ name }) => name === 'Outside frame action'));
  const invalid = await mcp.callRaw('browser_find', { tabId, pattern: '(' });
  assert.equal(invalid.isError, true);
  assert.deepEqual(invalid.structuredContent, { code: 'INVALID_PATTERN', retryable: false });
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
  await assertOutcome(mcp, { name: 'browser_form_fill', args: { tabId, fields } }, async (result) => {
    assert.equal(result.complete, false);
    assert.equal(result.entries.length, fields.length, 'every field has a receipt');
    assert.deepEqual(
      result.entries.slice(0, -1).map(({ verified }) => verified),
      Array(fields.length - 1).fill(true),
    );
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
  });
}

async function selectSeveral(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/parity');
  // Firefox evaluates a single expression.
  await page.evaluate(`(() => {
    globalThis.regionEvents = [];
    for (const type of ['input', 'change']) document.querySelector('#regions').addEventListener(type, ({ target }) =>
      regionEvents.push([type, ...Array.from(target.selectedOptions, ({ value }) => value)]));
  })()`);
  const regions = async () => {
    const { frames } = await mcp.call('browser_snapshot', { tabId });
    return frames.flatMap(({ elements }) => elements).find(({ label }) => label === 'Regions').ref;
  };
  const ref = await regions();
  await assertOutcome(
    mcp,
    { name: 'browser_select', args: { tabId, ref, labels: ['South', 'e'] } },
    async ({ verified, selected }) => {
      assert.equal(verified, true);
      assert.deepEqual(selected, ['South', 'East']);
      assert.deepEqual(await page.evaluate('regionEvents'), [
        ['input', 's', 'e'],
        ['change', 's', 'e'],
      ]);
    },
  );
  const refused = await mcp.callRaw('browser_select', { tabId, ref: await regions(), labels: ['North', 'Closed'] });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused), /Choice 2 is disabled/);
  const filled = await mcp.call('browser_form_fill', {
    tabId,
    fields: [
      { label: 'Regions', value: ['North', 'East'] },
      { label: 'Regions', value: ['Missing'] },
    ],
  });
  assert.equal(filled.entries[0].verified, true);
  assert.match(filled.entries[1].error, /Choice 1 is not an option/);
  await page.evaluate(`document.querySelector('#regions').addEventListener('change', ({ target }) =>
    target.replaceWith(target.cloneNode(true)))`);
  const replaced = await mcp.call('browser_select', { tabId, ref: await regions(), labels: ['South'] });
  assert.equal(replaced.verified, false);
  assert.match(replaced.observed, /replaced this control/);
}

async function waitAndBatch(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/parity');
  const { best } = await mcp.call('browser_find', { tabId, query: 'Updates checkbox' });
  const { ref } = best;
  await page.evaluate("document.querySelector('input[type=checkbox]').checked = true");
  await assertOutcome(mcp, { name: 'browser_wait', args: { tabId, ref, until: 'checked' } }, (receipt) =>
    assert.deepEqual(receipt, { tabId, until: 'checked', conditionMet: true }),
  );
  const steps = [
    { name: 'browser_element', arguments: { tabId, ref: '00000000-0000-0000-0000-000000000000:1' } },
    { name: 'browser_element', arguments: { tabId, ref } },
  ];
  await assertOutcome(mcp, { name: 'browser_batch', args: { steps, continueOnError: true } }, (continued) => {
    assert.equal(continued.complete, false);
    assert.match(continued.entries[0].error, /Stale/);
    assert.equal(continued.entries[1].result.element.checked, true);
  });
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
  await assertOutcome(mcp, { name: 'browser_diagnostics', args: { tabId, detail: true } }, (receipt) => {
    assert.ok(receipt.console.levels.warning > 0, JSON.stringify(receipt.console));
    assert.ok(receipt.network.requests > 0, JSON.stringify(receipt.network));
    assert.ok(receipt.detail.network.some(({ status }) => status === 200));
    assert.doesNotMatch(JSON.stringify(receipt), /Fixture diagnostic event|local-frame/);
  });
}

async function respondToDialogs(session) {
  const { mcp } = session;
  const { tabId, page } = await visit(session, '/dialogs');
  const dialog = (action, text) => mcp.call('browser_dialog', { tabId, action, ...(text && { text }) });
  if (session.browser === 'firefox') {
    assert.ok(!mcp.tools.some(({ name }) => name === 'browser_dialog'));
    const response = await mcp.callRaw('browser_dialog', { tabId, action: 'watch' });
    assert.equal(response.isError, true);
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
    await assertOutcome(
      mcp,
      { name: 'browser_dialog', args: { tabId, action, ...(text && { text }) } },
      async (receipt) => {
        assert.equal(receipt.accepted, action === 'accept');
        await session.waitFor(async () => !(await dialog('status')).dialog, 'the fixture dialog to close');
      },
    );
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

async function waitForDestination(session) {
  const { mcp, fixture } = session;
  const { tabId, page } = await visit(session, '/wait-conditions');
  const until = 'url_matches';
  const destination = fixture.url('/wait-destination');
  // Start the redirect late enough that the wait observes the page before it.
  const redirect = `void setTimeout(() => { location.href = '/redirect-middle'; }, 350)`;
  await page.evaluate(redirect);
  await assertOutcome(
    mcp,
    { name: 'browser_wait', args: { tabId, until, url: destination, timeoutMs: 5000 } },
    (receipt) => {
      assert.deepEqual(receipt, { tabId, until, conditionMet: true, url: destination });
    },
  );
  await waitForPage({ page, waitFor: session.waitFor }, destination);
  assert.deepEqual(await mcp.call('browser_wait', { tabId, until, url: fixture.url('/never'), timeoutMs: 100 }), {
    tabId,
    until,
    conditionMet: false,
    timedOut: true,
    scanLimited: false,
  });
  const pattern = `${fixture.url('/wait-dest')}*`;
  await mcp.call('browser_navigate', { tabId, url: fixture.url('/wait-conditions') });
  await waitForPage({ page, waitFor: session.waitFor }, fixture.url('/wait-conditions'));
  await page.evaluate(redirect);
  await assertOutcome(
    mcp,
    { name: 'browser_wait', args: { tabId, until: 'visible', selector: '#arrived', timeoutMs: 5000 } },
    ({ conditionMet, ref, label }) => {
      assert.deepEqual({ conditionMet, label }, { conditionMet: true, label: 'Arrived' });
      assert.ok(ref, 'the wait across a navigation did not return a ref');
    },
  );
  assert.equal((await mcp.call('browser_wait', { tabId, until, url: pattern })).url, destination);
}

async function waitForDelayedControl(session) {
  const { mcp, waitFor } = session;
  const { tabId } = await visit(session, '/wait-locator');
  const until = 'visible';
  await assertOutcome(
    mcp,
    { name: 'browser_wait', args: { tabId, selector: '#late-control', until, timeoutMs: 3000 } },
    async (receipt) => {
      assert.equal(receipt.conditionMet, true);
      await assertOutcome(mcp, { name: 'browser_element', args: { tabId, ref: receipt.ref } }, ({ element }) => {
        assert.equal(element.label, 'Late fixture control');
      });
    },
  );
  const frameId = await waitFor(async () => {
    const { frames } = await mcp.call('browser_snapshot', { tabId });
    return frames.find(({ url }) => url?.endsWith('/late-frame'))?.frameId;
  }, 'the late frame document');
  await assertOutcome(
    mcp,
    { name: 'browser_wait', args: { tabId, selector: '#frame-control', frameId, until, timeoutMs: 3000 } },
    (receipt) => {
      assert.equal(receipt.conditionMet, true);
      assert.ok(receipt.ref, 'the frame wait did not return a fresh ref');
    },
  );
  assertToolError(
    await mcp.callRaw('browser_wait', { tabId, selector: 'button', until, timeoutMs: 100 }),
    'CSS selector matched multiple elements. Choose a unique selector.',
  );
  assert.deepEqual(await mcp.call('browser_wait', { tabId, selector: '#missing-control', until, timeoutMs: 100 }), {
    tabId,
    until,
    conditionMet: false,
    timedOut: true,
    scanLimited: false,
  });
}

export const parity = [
  { id: 'find', title: 'Read frames and shadow DOM and rank repeated controls', run: findControls },
  { id: 'form-fill', title: 'Fill typed form fields and preserve manual entry', run: fillControls },
  { id: 'select-several', title: 'Select several options and report the final set', run: selectSeveral },
  { id: 'wait-and-batch', title: 'Wait for browser conditions and collect batch outcomes', run: waitAndBatch },
  { id: 'wait-destination', title: 'Wait for a redirect destination and a delayed control', run: waitForDestination },
  { id: 'wait-locator', title: 'Resolve a delayed control in the page and in a frame', run: waitForDelayedControl },
  { id: 'diagnostics', title: 'Sample redacted console and network activity', run: sampleDiagnostics },
  { id: 'dialogs', title: 'Read and respond to dialogs where the browser exposes them', run: respondToDialogs },
].map((scenario) => ({ ...scenario, browsers: ['chrome', 'firefox'], dpr: [1] }));
