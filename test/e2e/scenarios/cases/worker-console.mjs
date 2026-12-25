import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function register(page, script) {
  return page.evaluate(`(async () => {
    const registration = await navigator.serviceWorker.register(${JSON.stringify(script)});
    await navigator.serviceWorker.ready;
    return !!registration;
  })()`);
}

function controls(page) {
  return page.evaluate('navigator.serviceWorker.controller?.scriptURL');
}

async function logFrom(page, label) {
  const path = JSON.stringify('/worker-console-marker?label=' + label);
  assert.equal(await page.evaluate(`fetch(${path}).then(response => response.text())`), 'worker-served');
}

async function getWorkerLog({ mcp, waitFor }, tabId, label) {
  return waitFor(async () => {
    const reply = await mcp.call('browser_console', { tabId, source: 'service_worker' });
    return reply.coverage === 'associated-workers' && reply.entries.find(({ text }) => text.includes(label));
  }, 'an associated service worker log');
}

async function run(context) {
  const { mcp, fixture, openFixture, findPage, waitFor } = context;
  const { tabId, page } = await openFixture();
  const unrelatedUrl = fixture.otherUrl('/');
  await mcp.call('browser_open', { url: unrelatedUrl });
  const unrelated = await findPage(unrelatedUrl);
  const { subscriptionId } = await mcp.call('browser_console', {
    tabId,
    action: 'subscribe',
    source: 'service_worker',
  });
  assert.equal(await register(page, '/worker-console.js'), true);
  await waitFor(() => controls(page), 'the associated worker controls its tab');
  assert.equal(await register(unrelated, '/worker-console.js'), true);
  await waitFor(() => controls(unrelated), 'the unrelated worker controls its tab');
  await logFrom(page, 'associated-first');
  await logFrom(unrelated, 'foreign-fixture-worker');
  const event = await getWorkerLog(context, tabId, 'associated-first');
  assert.equal(event.source, 'service_worker');
  assert.equal(event.attribution, 'shared-worker');
  assert.ok(event.workerId);
  const notice = await waitFor(
    () =>
      mcp.notifications.find(
        ({ data }) => data.subscriptionId === subscriptionId && data.text?.includes('associated-first'),
      ),
    'an MCP worker console notification',
  );
  assert.equal(notice.data.workerId, event.workerId);
  assert.equal(await register(page, '/worker-console.js?updated'), true);
  await waitFor(async () => (await controls(page))?.endsWith('?updated'), 'the updated worker controls its tab');
  await logFrom(page, 'associated-updated');
  await getWorkerLog(context, tabId, 'associated-updated');
  await assertOutcome(mcp, { name: 'browser_console', args: { tabId, source: 'all' } }, ({ entries, coverage }) => {
    assert.equal(coverage, 'associated-workers');
    assert.ok(entries.some(({ text }) => text.includes('associated-updated')));
    assert.ok(!entries.some(({ text }) => text.includes('foreign-fixture-worker')));
  });
}

export const workerConsole = {
  id: 'worker-console',
  title: 'Observe associated service worker logs in packaged Chrome',
  browsers: ['chrome'],
  dpr: [1],
  run,
};
