import assert from 'node:assert/strict';

async function attachObserver(worker, tabId) {
  return worker.evaluate(`(async () => {
    const { acquireDebugger } = await import(chrome.runtime.getURL('platform/debugger-lease.js'));
    const lease = await acquireDebugger(chrome, { tabId: ${JSON.stringify(tabId)}, kind: 'watch' });
    const report = { urls: [], messages: [] };
    const targets = lease.watchTargets(['service_worker'], (target) => {
      report.urls.push(target.info.url);
      const unlisten = target.listen((method, event) => {
        if (method === 'Runtime.consoleAPICalled') report.messages.push(...event.args.map(({ value }) => value));
      });
      const runtime = target.domains.hold('Runtime');
      void runtime.ready.catch(() => {});
      return async () => { unlisten(); await runtime.release(); };
    });
    await targets.ready;
    globalThis.workerConsoleProbe = { report, close: async () => { await targets.release(); await lease.close(); } };
    return true;
  })()`);
}

async function installed(page) {
  return page.evaluate(`(async () => {
    const registration = await navigator.serviceWorker.register('/worker-console.js');
    await navigator.serviceWorker.ready;
    return !!registration;
  })()`);
}

async function run({ panel, mcp, fixture, openFixture, findPage, waitFor, note }) {
  const { tabId, page } = await openFixture();
  // Dynamic imports are supported by the packaged extension page. The background is a service worker.
  const unrelatedUrl = fixture.otherUrl('/');
  await mcp.call('browser_open', { url: unrelatedUrl });
  const unrelated = await findPage(unrelatedUrl);
  assert.equal(await attachObserver(panel, tabId), true);
  try {
    assert.equal(await installed(page), true);
    await waitFor(
      () => page.evaluate('Boolean(navigator.serviceWorker.controller)'),
      'the fixture service worker controls the tab',
    );
    assert.equal(
      await page.evaluate(`fetch('/worker-console-marker').then(response => response.text())`),
      'worker-served',
    );
    assert.equal(await installed(unrelated), true);
    await waitFor(
      () => unrelated.evaluate('Boolean(navigator.serviceWorker.controller)'),
      'the unrelated fixture worker controls its tab',
    );
    assert.equal(
      await unrelated.evaluate(`fetch('/worker-console-marker').then(response => response.text())`),
      'worker-served',
    );
    const probe = await panel.evaluate('globalThis.workerConsoleProbe.report');
    assert.ok(probe.urls.every((url) => new URL(url).origin === new URL(fixture.url('/')).origin));
    const observed = probe.urls.length
      ? `Service worker target observed. Fixture log seen: ${probe.messages.includes('worker-console-marker')}.`
      : 'Target auto-attach reported no service worker for the controlled tab.';
    note(observed);
    process.stdout.write(`worker-console: ${observed}\n`);
  } finally {
    await panel.evaluate('globalThis.workerConsoleProbe.close()');
  }
}

export const workerConsole = {
  id: 'worker-console',
  title: 'Probe service worker association in packaged Chrome',
  browsers: ['chrome'],
  dpr: [1],
  run,
};
