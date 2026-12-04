import assert from 'node:assert/strict';
import { assertToolError, elementRef, mainFrame } from './helpers.mjs';

const workflowName = 'Scenario workflow';
const noteValue = 'fixture-private-workflow-note';
const passwordValue = 'fixture-private-workflow-password';

function workflowCommand(panel, type, input = {}) {
  // Use the extension's own panel channel so workflow controls can move without breaking the scenario.
  return panel.evaluate(`new Promise((resolve, reject) => {
    const runtime = (globalThis.browser ?? globalThis.chrome).runtime;
    const port = runtime.connect({ name: 'ainsep-panel' });
    const id = crypto.randomUUID();
    port.onDisconnect.addListener(() => reject(new Error('The workflow panel channel disconnected.')));
    port.onMessage.addListener((message) => {
      if (message.id !== id) return;
      if (message.error) reject(new Error(message.error));
      else resolve(message.result);
      port.disconnect();
    });
    port.postMessage({ id, type: ${JSON.stringify(type)}, ...${JSON.stringify(input)} });
  })`);
}

async function recordActions(session, tabId) {
  const frame = await mainFrame(session, tabId);
  const note = elementRef(frame, 'Workflow note');
  const typed = await session.mcp.call('browser_type', { tabId, ref: note, text: noteValue });
  assert.equal(typed.verified, true, 'The workflow note was not written and verified.');
  const password = elementRef(frame, 'Sensitive field');
  const blocked = await session.mcp.callRaw('browser_type', { tabId, ref: password, text: passwordValue });
  assertToolError(blocked, 'Complete this sensitive action manually.');
  assert.equal(
    await session.page.evaluate("document.querySelector('#password').value"),
    '',
    'The attempted sensitive type changed the password field.',
  );

  const description = 'Mark workflow';
  const clicked = await session.mcp.call('browser_click', { tabId, ref: elementRef(frame, description) });
  assert.equal(clicked.dispatched, true, 'The recorded button click was not dispatched.');
  assert.equal(
    await session.page.evaluate("document.querySelector('#record-result').textContent"),
    'Workflow marked',
    'The recorded click did not reach the workflow fixture.',
  );
}

async function verifySavedWorkflow(panel, origin) {
  const saved = await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).storage.local
    .get('ainsepWorkflows').then(settings => settings.ainsepWorkflows)`);
  assert.equal(saved?.items?.length, 1, 'The recording did not save exactly one workflow.');
  const [{ id, ...item }] = saved.items;
  assert.ok(id, 'The saved workflow has no ID.');
  assert.deepEqual(
    item,
    {
      kind: 'recipe',
      name: workflowName,
      origin,
      path: '/recording',
      steps: [
        { action: 'type', path: '/recording', role: 'textbox', label: 'Workflow note' },
        { action: 'click', path: '/recording', role: 'button', label: 'Mark workflow' },
      ],
    },
    'The saved workflow did not preserve the two allowed MCP actions in order.',
  );
  const serialized = JSON.stringify(saved);
  assert.ok(!serialized.includes(noteValue), 'The workflow stored the value typed into the note.');
  assert.ok(!serialized.includes(passwordValue), 'The workflow stored the rejected password value.');
}

async function run(scenario) {
  const { tabId, page } = await scenario.openFixture('/recording');
  const session = { ...scenario, page };
  const origin = new URL(session.fixture.url('/recording')).origin;
  const { panel } = session;
  await workflowCommand(panel, 'workflow-record', { tabId });
  const started = await workflowCommand(panel, 'state');
  assert.deepEqual(started.workflows?.recording, { tabId, origin, count: 0 }, 'Workflow recording did not start.');
  await recordActions(session, tabId);
  const recorded = await workflowCommand(panel, 'state');
  assert.deepEqual(recorded.workflows?.recording, { tabId, origin, count: 2 }, 'Unexpected recorded action count.');
  await workflowCommand(panel, 'workflow-save', { name: workflowName });
  const stopped = await workflowCommand(panel, 'state');
  assert.ok(stopped.workflows, 'Workflow state was unavailable after saving.');
  assert.equal(stopped.workflows.recording, undefined, 'Saving the workflow did not stop recording.');
  await verifySavedWorkflow(panel, origin);
}

export const pageRecording = {
  id: 'page-recording',
  title: 'Record MCP actions as a workflow without storing input values',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
