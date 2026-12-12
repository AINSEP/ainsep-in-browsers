import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';
import { assertOutcome, assertToolError, elementRef, mainFrame } from './helpers.mjs';

const absentQuery = 'This marker will never appear';
const partialTimeout =
  'The browser call timed out. Delivery of the in-flight step is uncertain. Inspect the page before retrying.';

async function verifyBatchDeadline(session, tabId, company) {
  const checks = [
    { condition: 'text_present', query: 'Fixture form' },
    { condition: 'text_absent', query: absentQuery },
  ];
  const steps = [
    ...checks.map((check) => ({ name: 'browser_verify', arguments: { tabId, ...check } })),
    {
      name: 'browser_wait',
      // The injected companion clock expires while this real page wait is still pending.
      arguments: { tabId, query: absentQuery, timeoutMs: 12_000 },
    },
    { name: 'browser_type', arguments: { tabId, ref: company, text: 'Unexpected later action' } },
  ];
  const raw = await session.mcp.callRaw('browser_batch', { steps });
  const receipt = toolContent('browser_batch', raw);
  const entries = checks.map(({ condition }) => ({
    name: 'browser_verify',
    result: { tabId, condition, conditionMet: true },
  }));
  assert.deepEqual(
    receipt,
    {
      complete: false,
      entries,
      status: 'inspect_before_continuing',
      error: partialTimeout,
      errorDetails: { code: 'TIMEOUT', retryable: false },
      failedTool: 'browser_wait',
    },
    'The companion deadline did not return the two bridge checkpoints and identify the in-flight wait.',
  );
  assert.equal(raw.content?.[0]?.type, 'text', 'MCP did not return the partial batch result as text.');
  assert.deepEqual(JSON.parse(raw.content[0].text), receipt, 'MCP text and structured batch content differ.');
  assert.equal(
    await session.page.evaluate("document.querySelector('#company').value"),
    '',
    'The batch executed the action after the expired step.',
  );
}

function formFields(frame) {
  // Ensure a value above the former text cap survives the bridge before the next field fails.
  const longName = 'First fixture field '.repeat(150).trim();
  return [
    { ref: elementRef(frame, 'Name'), kind: 'text', text: longName },
    { ref: elementRef(frame, 'Email'), kind: 'text', text: 'form@example.test' },
    { ref: elementRef(frame, 'Company'), kind: 'text', text: 'Later fixture field' },
  ];
}

function readForm(page) {
  return page.evaluate(`(() => {
    const [name, email, company] = ['name', 'email', 'company'].map(id => document.getElementById(id));
    return { name: name.value, email: email.value, company: company.value, emailDisabled: email.disabled };
  })()`);
}

async function verifyPartialForm(session, tabId, fields) {
  // Each field passes preflight. The first input event changes the second field before it is dispatched.
  await session.page.evaluate(`document.querySelector('#name').addEventListener('input', () => {
    document.querySelector('#email').disabled = true;
  }, { once: true })`);
  await assertOutcome(session.mcp, { name: 'browser_fill_form', args: { tabId, fields } }, async (receipt) => {
    assert.deepEqual(
      receipt,
      {
        tabId,
        complete: false,
        entries: [{ field: 1, dispatched: true, observed: 'The field reflects the requested value.' }],
        failedField: 2,
        error: 'The element is disabled.',
      },
      'Form fill did not preserve the first field receipt and stop on the second field.',
    );
    assert.deepEqual(
      await readForm(session.page),
      { name: fields[0].text, email: '', company: '', emailDisabled: true },
      'The partial form fill changed a field beyond its successful prefix.',
    );
  });
}

async function verifyPreflight(session, tabId, fields) {
  const before = await readForm(session.page);
  const retry = [{ ...fields[0], text: 'Unexpected preflight write' }, ...fields.slice(1)];
  const raw = await session.mcp.callRaw('browser_fill_form', { tabId, fields: retry });
  assertToolError(raw, 'The element is disabled.');
  assert.deepEqual(await readForm(session.page), before, 'Form fill wrote a value despite failed preflight.');
}

async function run(scenario) {
  const { tabId, page } = await scenario.openFixture('/form');
  const session = { ...scenario, page };
  const fields = formFields(await mainFrame(session, tabId));
  // Verify the form first so the cancelled wait can unwind independently at the end of the scenario.
  await verifyPartialForm(session, tabId, fields);
  await verifyPreflight(session, tabId, fields);
  await verifyBatchDeadline(session, tabId, fields[2].ref);
}

export const batchAndFormDeadlines = {
  id: 'batch-and-form-deadlines',
  title: 'Preserve partial receipts on a companion deadline and a form failure',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  shortCompanionDeadline: true,
  run,
};
