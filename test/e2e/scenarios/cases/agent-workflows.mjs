import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function shortcuts(mcp, action, fields) {
  return mcp.call('browser_shortcuts', { action, ...fields });
}

async function verifyCheck({ mcp, fixture, openFixture, panel }) {
  const { tabId } = await openFixture('/reports');
  const args = { action: 'create_check', tabId, name: 'Report ready', phrase: 'Ready to download', minutes: 60 };
  const check = await assertOutcome(mcp, { name: 'browser_shortcuts', args }, (reply) => {
    assert.equal(reply.kind, 'check');
    assert.equal(reply.minutes, 60);
  });
  const shortcutId = check.id;
  const alarm = `ainsep.workflow.${shortcutId}`;
  const alarmState = () =>
    panel.evaluate(`(globalThis.browser ?? globalThis.chrome).alarms.get(${JSON.stringify(alarm)})`);
  assert.equal((await alarmState()).periodInMinutes, 60);
  const absent = await shortcuts(mcp, 'run', { shortcutId });
  assert.equal(absent.outcome.matched, false, absent.outcome.status);
  fixture.setReportReady(true);
  const present = await shortcuts(mcp, 'run', { shortcutId });
  assert.equal(present.outcome.matched, true, present.outcome.status);
  assert.equal(present.outcome.status, 'Phrase found.');
  const saved = await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).storage.local.get('ainsepWorkflows')
    .then(({ ainsepWorkflows }) => ainsepWorkflows.items.find(({ id }) => id === ${JSON.stringify(shortcutId)}).outcome)`);
  assert.deepEqual(saved.copy, { key: 'phraseFound' });
  assert.equal(saved.status, undefined);
  assert.equal((await shortcuts(mcp, 'list', { kind: 'check' })).shortcuts[0].id, shortcutId);
  await shortcuts(mcp, 'schedule', { shortcutId, minutes: 0 });
  assert.equal(await alarmState(), undefined);
  assert.equal((await shortcuts(mcp, 'resume_schedules')).paused, false);
  await shortcuts(mcp, 'delete', { shortcutId });
  assert.equal((await shortcuts(mcp, 'list', { kind: 'check' })).shortcuts.length, 0);
}

async function verifyRecording({ mcp, fixture, openFixture, waitFor }) {
  const { tabId, page } = await openFixture('/workflow-record-fixture');
  const { recordingId } = await shortcuts(mcp, 'record_start', { tabId });
  await mcp.call('browser_click', { tabId, selector: '#prepare' });
  await mcp.call('browser_type', { tabId, selector: '#record-note', text: 'fixture-original-input' });
  const navigate = (path) => mcp.call('browser_navigate', { tabId, url: fixture.url(path) });
  await navigate('/next');
  await waitFor(
    () => page.evaluate('location.pathname === "/next" && document.readyState === "complete"'),
    'the recorded navigation',
  );
  const saved = await shortcuts(mcp, 'record_save', { recordingId, name: 'Prepare a report' });
  assert.equal(saved.state, 'saved');
  assert.deepEqual(saved.valueSteps, [1]);
  const recipe = await shortcuts(mcp, 'get', { shortcutId: saved.id });
  assert.deepEqual(
    recipe.steps.map(({ action }) => action),
    ['click', 'type', 'navigate'],
  );
  assert.ok(!JSON.stringify(recipe).includes('fixture-original-input'));
  await navigate('/workflow-record-fixture');
  await waitFor(
    () => page.evaluate('location.pathname === "/workflow-record-fixture" && document.readyState === "complete"'),
    'the replay start page committed',
  );
  assert.equal(
    (await shortcuts(mcp, 'run', { tabId, shortcutId: saved.id, values: { 1: 'fixture-new-input' } })).steps,
    3,
  );
  assert.equal(await page.evaluate('sessionStorage.getItem("record-note")'), 'fixture-new-input');
  assert.equal((await shortcuts(mcp, 'get', { shortcutId: saved.id })).outcome.status, 'Completed 3 steps.');
  const second = await shortcuts(mcp, 'record_start', { tabId });
  assert.equal((await shortcuts(mcp, 'record_discard', { recordingId: second.recordingId })).state, 'discarded');
}

export const agentWorkflows = {
  id: 'agent-workflows',
  title: 'Create a page check and record and replay a workflow',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(context) {
    await verifyCheck(context);
    await verifyRecording(context);
    context.note('Workflow outcomes were stored as message keys and delivered to the agent as readable English.');
  },
};
