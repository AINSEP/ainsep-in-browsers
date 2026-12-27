import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createController } from '../../../src/core/controller/index.js';
import { validateCall } from '../../../src/protocol/tools.js';

const tabId = 7;
const origin = 'https://fixture.test';
const owner = 'mcp:1';
const refA = '143ed084-f2ac-4051-9f4e-79e0f3a6d026:1';
const refB = '143ed084-f2ac-4051-9f4e-79e0f3a6d026:2';

async function setup({ beforeRun = () => {}, capture, pointer, keyboard, actResult = () => ({
  dispatched: true, verified: true, observed: 'Observed change.',
}) } = {}) {
  const tab = { id: tabId, url: `${origin}/settings` };
  const documentId = 'current-document';
  const operations = [];
  const ports = {
    browser: {
      tab: async () => tab,
      hasAccess: async () => true,
      frames: async () => [{ frameId: 0, documentLifecycle: 'active', documentId, url: tab.url }],
      async runInPage(tabId, id, operation) {
        assert.equal(id, documentId);
        operations.push(operation);
        await beforeRun(operation);
        switch (operation.kind) {
          case 'snapshot': return { title: 'Settings', elements: [{ ref: refA }, { ref: refB }] };
          case 'picture-point': return { ...operation.point, role: 'button', label: 'Updates' };
          case 'inspect': return { role: 'textbox', label: 'Examples', signature: 'signature' };
          case 'act': return actResult(operation);
          case 'wait-probe': return { matched: false, omitted: true };
          case 'verify-ref': return { matched: true };
          case 'extract': return { fields: { topic: 'Settings' }, omitted: [] };
          case 'page-metrics': return { readyState: 'complete', resourceTypes: { script: 2 } };
          case 'key-focus':
          case 'key-verify': return { focused: true };
          default: throw new Error(`Unexpected probe ${operation.kind}`);
        }
      },
    },
    capture: { screenshot: capture },
    nativeInput: { pointer, keyboard },
  };
  const controller = createController(ports, { reviewActions: true });
  controller.connect(owner, 'Test MCP client');
  controller.connect('other', 'Other client');
  await controller.share({ tabId, origin, owner, panel: owner });
  const pending = () => controller.stateFor(owner, tab).approvals;
  async function approval() {
    for (let attempt = 0; attempt < 30; attempt++) {
      const [review] = pending();
      if (review) return review;
      await setImmediate();
    }
    assert.fail('Expected an approval.');
  }
  return { controller, operations, tab, pending, approval, call: (name, args, signal) => controller.call(owner, name, { args: { tabId, ...args }, signal }) };
}

test('a manual handoff pauses the owner tab and only a user resume clears it', async () => {
  const { controller, tab, call } = await setup();
  await call('browser_snapshot');
  const requested = await call('browser_handoff', { action: 'request', reason: 'login', instructions: 'Complete sign-in here.' });
  assert.equal(requested.status, 'waiting_for_user');
  const [handoff] = controller.stateFor(owner, tab).handoffs;
  assert.deepEqual({ ...handoff, id: undefined }, {
    id: undefined, tabId, origin, label: 'Test MCP client', reason: 'login', instructions: 'Complete sign-in here.',
  });
  assert.equal((await call('browser_handoff', { action: 'status' })).status, 'waiting_for_user');
  await assert.rejects(call('browser_snapshot'), /resume it in the sidebar/);
  await assert.rejects(controller.call('other', 'browser_handoff', { args: { tabId, action: 'status' } }), /not shared/);
  await assert.rejects(controller.resumeHandoff(handoff.id, 8), /no longer waiting/);
  await controller.resumeHandoff(handoff.id, tabId);
  assert.equal((await call('browser_handoff', { action: 'status' })).status, 'ready');
  await assert.rejects(call('browser_element', { ref: refA }), /Stale or unknown/);
  assert.equal((await call('browser_snapshot')).frames.length, 1);

  await call('browser_handoff', { action: 'request', reason: 'verification' });
  const [second] = controller.stateFor(owner, tab).handoffs;
  tab.url = 'https://other.test/';
  controller.tabChanged(tabId, { url: tab.url });
  assert.equal((await call('browser_handoff', { action: 'status' })).status, 'waiting_for_user');
  assert.equal((await controller.resumeHandoff(second.id, tabId)).status, 'ready');
});

test('screenshot pointer requires a reviewed recheck and consumes the picture', async () => {
  let captures = 0;
  const captureSessions = [];
  let sent = 0;
  let changed = false;
  const { controller, approval, call } = await setup({
    async capture({ pictureId, session, region }) {
      captures++;
      captureSessions.push(Boolean(session));
      assert.equal(region.width, 100);
      return { width: 60, height: 60, viewport: { width: 300, height: 200 }, region,
        mimeType: 'image/jpeg', data: changed ? 'changed' : 'original', pointerReady: Boolean(pictureId) };
    },
    async pointer({ start, end, approve, check }) {
      await check();
      await approve({ start: await start(), end: await end(), session: { send() {} }, captureImage: (run) => run() });
      await check();
      await start();
      sent++;
      return { dispatched: true };
    },
  });
  async function screenshot() {
    const image = call('browser_screenshot', { region: { x: 10, y: 20, width: 100, height: 100 } });
    controller.finishApproval((await approval()).id, true);
    return (await image).screenshotId;
  }
  const screenshotId = await screenshot();
  const gesture = { screenshotId, gesture: 'drag', point: { x: 25, y: 35 }, end: { x: 65, y: 70 } };
  await assert.rejects(call('browser_pointer', { ...gesture, point: { x: 0, y: 0 } }), /inside the approved screenshot/);
  const action = call('browser_pointer', gesture);
  const review = await approval();
  assert.match(review.description, /Drag button “Updates” at \(25, 35\) onto button “Updates” at \(65, 70\)/);
  assert.deepEqual(review.points, [{ x: 0.15, y: 0.15 }, { x: 0.55, y: 0.5 }]);
  assert.equal(review.preview, 'data:image/jpeg;base64,original');
  assert.equal(sent, 0);
  controller.finishApproval(review.id, true);
  assert.equal((await action).dispatched, true);
  assert.equal(sent, 1);
  assert.equal(captures, 3);
  assert.deepEqual(captureSessions, [false, true, true], 'the preview capture is followed by two session rechecks');
  await assert.rejects(call('browser_pointer', gesture), /screenshot is stale/);

  const invalidated = call('browser_pointer', { ...gesture, screenshotId: await screenshot() });
  const secondReview = await approval();
  changed = true;
  controller.finishApproval(secondReview.id, true);
  await assert.rejects(invalidated, /visible screenshot changed/);
  assert.equal(sent, 1);
});

test('form fields are preflighted together before any input is approved', async () => {
  let reject = true;
  const { controller, operations, approval, pending, call } = await setup({
    beforeRun({ kind, ref }) {
      if (reject && kind === 'inspect' && ref === refB) throw new Error('Sensitive form field.');
    },
  });
  const fields = [{ kind: 'text', ref: refA, text: 'First' }, { kind: 'text', ref: refB, text: 'Second' }];
  await call('browser_snapshot');
  await assert.rejects(call('browser_fill_form', { fields }), /Sensitive form field/);
  assert.equal(pending().length, 0);
  assert.equal(operations.filter(({ kind }) => kind === 'act').length, 0);
  reject = false;
  const checkpoints = [];
  const form = controller.call(owner, 'browser_fill_form', { args: { tabId, fields }, checkpoint: (progress, entry) => checkpoints.push([progress, entry]) });
  controller.finishApproval((await approval()).id, true);
  const secondReview = await approval();
  assert.deepEqual(checkpoints, [[1, { field: 1, dispatched: true, observed: 'Observed change.' }]]);
  controller.finishApproval(secondReview.id, false);
  const result = await form;
  assert.equal(result.complete, false);
  assert.equal(result.failedField, 2);
  assert.equal(result.entries[0].field, 1);
  assert.equal(result.entries[0].dispatched, true);
  assert.equal(operations.filter(({ kind }) => kind === 'act').length, 1);
  assert.equal(JSON.stringify(result).includes('First'), false);
  assert.deepEqual(checkpoints, [[1, result.entries[0]]]);
});

for (const [result, complete] of [
  [{ dispatched: true, checked: true }, true],
  [{ dispatched: false, checked: false }, false],
  [{ dispatched: 'queued', requiresDialog: true }, false],
  [{ dispatched: 'unknown' }, false],
]) {
  test(`form checkpoints the sanitized receipt for ${JSON.stringify(result)}`, async () => {
    const { controller, approval, call } = await setup({ actResult: () => result });
    await call('browser_snapshot');
    const fields = [{ kind: 'check', ref: refA, checked: true }];
    const checkpoints = [];
    const form = controller.call(owner, 'browser_fill_form', { args: { tabId, fields }, checkpoint: (progress, entry) => checkpoints.push([progress, entry]) });
    controller.finishApproval((await approval()).id, true);
    const outcome = await form;
    assert.equal(outcome.complete, complete);
    assert.equal(outcome.status, complete ? undefined : 'inspect_before_continuing');
    assert.deepEqual(checkpoints, [[1, { field: 1, dispatched: result.dispatched, observed: undefined,
      ...(result.checked !== undefined && { checked: result.checked }) }]]);
    assert.deepEqual(outcome.entries, [checkpoints[0][1]]);
  });
}

test('ref checks return match state without echoing values and text absence preserves scan limits', async () => {
  const { call } = await setup();
  await call('browser_snapshot');
  assert.deepEqual(await call('browser_verify', { ref: refA, condition: 'value', value: 'Keep private' }),
    { tabId, condition: 'value', conditionMet: true });
  assert.deepEqual(await call('browser_verify', { query: 'Keep private', condition: 'text_absent' }),
    { tabId, condition: 'text_absent', conditionMet: false, scanLimited: true });
  assert.deepEqual(await call('browser_page_metrics'), { tabId, readyState: 'complete', resourceTypes: { script: 2 } });
});

test('trusted key input inspects, approves, and rechecks the focused snapshot reference', async () => {
  let keyboardCalls = 0;
  const { controller, operations, approval, call } = await setup({
    async keyboard({ prepare, verify, key, shift }) {
      assert.equal(key, 'Tab');
      assert.equal(shift, true);
      keyboardCalls++;
      await prepare();
      await verify();
      return { dispatched: true };
    },
  });
  await call('browser_snapshot');
  const press = call('browser_press', { ref: refA, native: true, shift: true, key: 'Tab' });
  const review = await approval();
  assert.match(review.description, /Shift\+Tab/);
  assert.equal(keyboardCalls, 0);
  controller.finishApproval(review.id, true);
  assert.equal((await press).dispatched, true);
  assert.deepEqual(operations.map(({ kind }) => kind), ['snapshot', 'change-start', 'inspect', 'key-focus', 'key-verify']);
});

test('new tool schemas reject unreviewed coordinate, keyboard and form combinations', () => {
  assert.throws(() => validateCall('browser_press', { tabId, ref: refA, key: 'Tab' }), /requires native/);
  assert.throws(() => validateCall('browser_press', { tabId, ref: refA, key: 'Enter', native: true, shift: true }), /Shift is available/);
  assert.throws(() => validateCall('browser_pointer', { tabId, screenshotId: refA.slice(0, 36),
    gesture: 'drag', point: { x: 1, y: 2 } }), /destination/);
  assert.throws(() => validateCall('browser_fill_form', { tabId, fields: [{ kind: 'text', ref: refA, label: 'wrong' }] }), /matching its kind/);
  assert.throws(() => validateCall('browser_verify', { tabId, ref: refA, condition: 'value' }), /Provide a value/);
});

test('extraction and element screenshots reject stale or ambiguous capture scopes', async () => {
  let selected;
  const { controller, approval, call, operations } = await setup({
    async capture({ elementRef }) {
      selected = elementRef;
      return { width: 60, height: 60, viewport: { width: 300, height: 200 }, mimeType: 'image/jpeg',
        target: { role: 'button', label: 'Options' }, data: 'original' };
    },
  });
  const extraction = { ref: refA, fields: [{ name: 'topic', kind: 'title' }] };
  await assert.rejects(call('browser_extract', extraction), /Stale or unknown/);
  await assert.rejects(call('browser_screenshot', { ref: refA }), /main-page element/);
  await call('browser_snapshot');
  const extracted = await call('browser_extract', extraction);
  assert.match(extracted.fileId, /^[a-f0-9-]{36}$/, 'the extraction is saved as a reusable artifact');
  assert.deepEqual(extracted,
    { tabId, fields: { topic: 'Settings' }, omitted: [], fileId: extracted.fileId, untrustedPageContent: true });
  assert.equal(operations.at(-1).ref, refA);
  const screenshot = call('browser_screenshot', { ref: refA });
  const review = await approval();
  assert.match(review.description, /masked screenshot of button “Options”/);
  assert.equal(selected, refA);
  controller.finishApproval(review.id, true);
  assert.equal((await screenshot).target.label, 'Options');
  await assert.rejects(call('browser_extract', { ...extraction, frameId: 0 }), /Choose an element or a frame/);
  await assert.rejects(call('browser_screenshot', { ref: refA, region: { x: 0, y: 0, width: 9, height: 9 } }),
    /Choose an element or a viewport region/);
});

test('a full-page screenshot requires approval on its shared document and yields no pointer identifier', async () => {
  const { controller, approval, call, tab } = await setup({
    pointer: async () => assert.fail('Full-page capture cannot supply pointer coordinates.'),
    async capture({ fullPage, pictureId, documentId, origin: captureOrigin }) {
      assert.equal(fullPage, true);
      assert.equal(pictureId, undefined);
      assert.equal(documentId, 'current-document');
      assert.equal(captureOrigin, origin);
      return { mimeType: 'image/jpeg', data: 'masked', regionsMasked: 1, width: 150, height: 500,
        viewport: { width: 300, height: 210 }, documentSize: { width: 300, height: 1000 }, pointerReady: true };
    },
  });
  await assert.rejects(call('browser_screenshot', { fullPage: true, ref: refA }), /cannot use a ref or region/);
  await assert.rejects(call('browser_screenshot', { fullPage: true, region: { x: 0, y: 0, width: 9, height: 9 } }), /cannot use a ref or region/);
  const args = { fullPage: true };
  const denied = assert.rejects(call('browser_screenshot', args), /declined or cancelled/);
  const review = await approval();
  assert.match(review.description, /masked full-page screenshot/);
  assert.equal(review.preview, 'data:image/jpeg;base64,masked');
  controller.finishApproval(review.id, false);
  await denied;

  const allowed = call('browser_screenshot', args);
  controller.finishApproval((await approval()).id, true);
  const screenshot = await allowed;
  assert.deepEqual(screenshot.image, { mimeType: 'image/jpeg', data: 'masked' });
  assert.deepEqual(screenshot.documentSize, { width: 300, height: 1000 });
  assert.equal(screenshot.fullPage, true);
  assert.equal(Object.hasOwn(screenshot, 'screenshotId'), false);

  const navigated = assert.rejects(call('browser_screenshot', args), /page or session changed/);
  const stale = await approval();
  tab.url = origin + '/another-page';
  controller.finishApproval(stale.id, true);
  await navigated;
});

test('wait and verify accept a single observation target and reject mixed scopes', () => {
  const wait = (input) => validateCall('browser_wait', { tabId, ...input });
  const verify = (input) => validateCall('browser_verify', { tabId, ...input });
  const query = 'Status';
  assert.deepEqual(wait({ query, frameId: 0, until: 'absent', timeoutMs: 50 }), {
    tabId, query, frameId: 0, until: 'absent', timeoutMs: 50,
  });
  assert.deepEqual(wait({ ref: refA, timeoutMs: 120_000 }), { tabId, ref: refA, timeoutMs: 120_000 });
  assert.throws(() => wait({ query, ref: refA }), /Choose one query or reference/);
  assert.throws(() => wait({}), /Choose one query or reference/);
  assert.throws(() => wait({ ref: refA, frameId: 0 }), /frameId only with a text query/);
  for (const timeoutMs of [49, 150.5]) {
    assert.throws(() => wait({ query, timeoutMs }), /Invalid timeoutMs/);
  }

  assert.deepEqual(verify({ condition: 'text_present', query, frameId: 0 }), { tabId, condition: 'text_present', query, frameId: 0 });
  assert.deepEqual(verify({ condition: 'value', ref: refA, value: '' }), { tabId, condition: 'value', ref: refA, value: '' });
  for (const invalid of [
    { condition: 'text_present' },
    { condition: 'text_absent', query, ref: refA },
    { condition: 'visible', query },
    { condition: 'enabled', ref: refA, query },
    { condition: 'checked', ref: refA, frameId: 0 },
  ]) {
    assert.throws(() => verify(invalid), /Use query and optional frameId for text/);
  }
  assert.throws(() => verify({ condition: 'visible', ref: refA, value: '' }), /Provide a value only for a value check/);
});

test('workflow-facing tool arguments require action-specific URLs, prompt responses, and handoff details', () => {
  const url = `${origin}/details`;
  assert.deepEqual(validateCall('browser_tab', { tabId, action: 'open', url }), { tabId, action: 'open', url });
  assert.deepEqual(validateCall('browser_tab', { tabId, action: 'focus' }), { tabId, action: 'focus' });
  assert.throws(() => validateCall('browser_tab', { tabId, action: 'open' }), /URL only for the open action/);
  assert.throws(() => validateCall('browser_tab', { tabId, action: 'close', url }), /URL only for the open action/);

  const prompt = { tabId, action: 'accept', text: '' };
  assert.deepEqual(validateCall('browser_dialog', prompt), prompt);
  assert.throws(() => validateCall('browser_dialog', { tabId, action: 'dismiss', text: 'Unused' }), /Prompt text requires the accept action/);

  const request = { tabId, action: 'request', reason: 'manual', instructions: 'Please review.' };
  assert.deepEqual(validateCall('browser_handoff', request), request);
  assert.throws(() => validateCall('browser_handoff', { tabId, action: 'request' }), /Provide a reason/);
  assert.throws(() => validateCall('browser_handoff', { tabId, action: 'status', instructions: 'Unused' }), /only when requesting handoff/);
});

test('extraction accepts many distinct fields and limits matches to text-bearing fields', () => {
  const extract = (fields) => validateCall('browser_extract', { tabId, fields });
  const title = { name: 'title', kind: 'title' };
  const filteredText = { name: 'summary', kind: 'text', match: '  Ready  ' };
  assert.deepEqual(extract([title, filteredText]), { tabId, fields: [title, filteredText] });
  assert.throws(() => extract([title, { ...filteredText, name: 'title' }]), /field names must be unique/);
  assert.throws(() => extract([{ ...title, match: 'Ready' }]), /Use a nonempty text match/);
  assert.throws(() => extract([{ ...filteredText, match: '   ' }]), /Use a nonempty text match/);
  const manyFields = Array.from({ length: 12 }, (_, index) => ({ name: `text${index}`, kind: 'text' }));
  assert.deepEqual(extract(manyFields).fields, manyFields);
  for (const fields of [[], [null], [[]], [{ kind: 'text' }], [{ ...title, unknown: 'value' }]]) {
    assert.throws(() => extract(fields), /Invalid fields/);
  }
});

test('extraction describes repeated records by an item selector and named, typed columns', () => {
  const extract = (field) => validateCall('browser_extract', { tabId, fields: [{ name: 'orders', kind: 'records', ...field }] });
  const columns = [{ name: 'title', selector: 'h3' }, { name: 'total', selector: '.total', type: 'number', optional: true }];
  const request = { item: '.order', within: '#open', columns, match: 'desk', start: 0 };
  assert.deepEqual(extract(request).fields, [{ name: 'orders', kind: 'records', ...request }]);
  for (const field of [{ columns }, { item: '.order' }]) assert.throws(() => extract(field), /item selector and columns/);
  assert.throws(() => extract({ item: '.order', columns: [columns[0], columns[0]] }), /column names must be unique/);
  for (const field of [{ item: '.order' }, { within: '#open' }, { columns }]) {
    assert.throws(() => extract({ kind: 'text', ...field }), /only with records/);
  }
  for (const kind of ['text', 'headings', 'links', 'table']) {
    assert.deepEqual(extract({ kind, start: 3 }).fields, [{ name: 'orders', kind, start: 3 }]);
  }
  assert.throws(() => extract({ kind: 'title', start: 1 }), /A title has no later parts/);
  for (const invalid of [[], [{ selector: 'h3' }], [{ name: 'total', type: 'money' }]]) {
    assert.throws(() => extract({ item: '.order', columns: invalid }), /Invalid fields/);
  }
});

test('schema validation preserves the order and wording of argument errors', () => {
  const invalidArguments = { message: 'Invalid tool arguments.' };
  assert.throws(() => validateCall('unknown', null), { message: 'Unknown Ainsep tool.' }, 'tool lookup precedes validation');
  for (const args of [null, [], 1, { tabId, extra: true }, {}]) {
    assert.throws(() => validateCall('browser_snapshot', args), invalidArguments, `argument shape ${JSON.stringify(args)}`);
  }
  const region = { x: 0, y: 0, width: 9, height: 9 };
  assert.throws(
    () => validateCall('browser_screenshot', { tabId, fullPage: true, ref: refA, region }),
    { message: 'Full-page capture cannot use a ref or region.' },
    'the full-page error takes precedence when both screenshot scopes are present',
  );
  const step = { name: 'browser_press', arguments: { tabId, ref: refA, key: 'ArrowLeft', native: true, shift: true } };
  const batch = { steps: [step] };
  assert.equal(validateCall('browser_batch', batch), batch, 'a valid nested call preserves the input object');
  step.arguments.extra = true;
  assert.throws(() => validateCall('browser_batch', batch), invalidArguments, 'nested calls apply their own argument schema');
});

test('attachment and form arrays validate their elements and keep uniqueness checks distinct', () => {
  const fileId = '00000000-0000-4000-8000-000000000000';
  const attach = { tabId, ref: refA, fileIds: [fileId, fileId.replace(/0$/, '1')] };
  assert.equal(validateCall('browser_upload', attach), attach, 'unique attachment IDs pass their schema');
  assert.throws(
    () => validateCall('browser_upload', { ...attach, fileIds: [fileId, fileId] }),
    { message: 'Invalid fileIds.' },
    'the attachment schema rejects duplicate IDs',
  );
  const paths = { tabId, ref: refA, paths: ['/files/report.pdf'] };
  assert.equal(validateCall('browser_upload', paths), paths, 'local paths are a source on their own');
  const screenshot = { tabId, ref: refA, screenshot: true };
  assert.equal(validateCall('browser_upload', screenshot), screenshot, 'a screenshot is a source on its own');
  const oneSource = { message: 'Choose exactly one of fileIds, paths or screenshot.' };
  for (const args of [
    { tabId, ref: refA },
    { tabId, ref: refA, screenshot: false },
    { ...attach, paths: paths.paths },
    { ...paths, screenshot: true },
  ]) {
    assert.throws(() => validateCall('browser_upload', args), oneSource, JSON.stringify(args));
  }
  const field = { ref: refA, kind: 'check', checked: false };
  assert.throws(
    () => validateCall('browser_fill_form', { tabId, fields: [field, { ...field, checked: true }] }),
    { message: 'Use a different ref for every field and provide the value matching its kind.' },
    'the form validator rejects duplicate refs even when the values differ',
  );
});
