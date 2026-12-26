import assert from 'node:assert/strict';
import { panelRequest } from '../../panel-request.mjs';
import { waitForConnectedPanel } from '../controls.mjs';
import { readSavedWorkflows } from './saved-workflows.mjs';

const checkId = '33e33a70-3e64-4d21-a9bf-85abdd80a4d5';
const storageKey = 'ainsepWorkflows';

async function seedLegacy(panel, record) {
  await panel.evaluate(`(async () => {
    await chrome.storage.local.set({ ${storageKey}: ${JSON.stringify(record)} });
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('ainsep-trusted');
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('records', 'readwrite');
        transaction.objectStore('records').delete('${storageKey}');
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onabort = () => { db.close(); reject(transaction.error); };
      };
      request.onerror = () => reject(request.error);
    });
  })()`);
}

async function reload(context, panel) {
  const { openPanel, waitFor } = context;
  // Reload closes the current target, so defer it until the browser replies to the evaluation.
  await panel.evaluate('void setTimeout(() => chrome.runtime.reload(), 0)');
  await waitFor(async () => !(await panel.isOpen()), 'reload to close the original sidebar');
  const after = await waitFor(async () => {
    const candidate = await openPanel();
    if (await candidate.evaluate('Boolean(globalThis.chrome?.tabs?.get)').catch(() => false)) return candidate;
    await candidate.close().catch(() => {});
    return false;
  }, 'the reloaded sidebar');
  await waitForConnectedPanel(after, waitFor);
  return after;
}

async function run(context) {
  const { fixture, panel, openMcp } = context;
  const item = {
    kind: 'check',
    id: checkId,
    name: 'Legacy report',
    path: '/reports',
    phrase: 'Ready to download',
    origin: new URL(fixture.url('/')).origin,
    minutes: 60,
  };
  const record = { paused: false, items: [item] };
  await seedLegacy(panel, record);
  const upgraded = await reload(context, panel);
  assert.deepEqual(await readSavedWorkflows(upgraded), record);
  const alarm = await upgraded.evaluate(`chrome.alarms.get('ainsep.workflow.${checkId}')`);
  assert.equal(alarm.periodInMinutes, 60);
  const restarted = await reload(context, upgraded);
  assert.deepEqual(await readSavedWorkflows(restarted), record);

  const mcp = await openMcp();
  const runShortcut = (action, fields) => mcp.call('browser_shortcuts', { action, ...fields });
  fixture.setReportReady(true);
  assert.equal((await runShortcut('run', { shortcutId: checkId })).outcome.matched, true);
  const { tabId } = await mcp.call('browser_open', { url: fixture.url('/recording') });
  await panelRequest(restarted.evaluate, 'workflow-record', { tabId });
  await mcp.call('browser_click', { tabId, selector: '#record-click' });
  await panelRequest(restarted.evaluate, 'workflow-save', { name: 'After migration' });
  assert.equal((await readSavedWorkflows(restarted)).items.length, 2);
}

export const workflowMigration = {
  id: 'workflow-migration',
  title: 'Migrate a legacy workflow, restart, restore its schedule and save a recording',
  browsers: ['chrome'],
  dpr: [1],
  reloadExtension: true,
  run,
};
