import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function measurements(page) {
  return page.evaluate(`({
    width: innerWidth,
    narrow: matchMedia('(max-width: 400px)').matches,
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
    touch: navigator.maxTouchPoints,
    timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: new Intl.NumberFormat().resolvedOptions().locale
  })`);
}

async function offline({ mcp, fixture }, { tabId, page }) {
  const url = JSON.stringify(fixture.url('/fixture-download.txt'));
  const fetchFixture = () => page.evaluate(`fetch(${url}, { cache: 'no-store' }).then(({ok}) => ok, () => false)`);
  const setting = await mcp.call('browser_emulate', { tabId, action: 'set', network: { offline: true } });
  assert.ok(setting.applied.includes('network'), JSON.stringify(setting.failures));
  assert.equal(await fetchFixture(), false);
  assert.equal(await page.evaluate('navigator.onLine'), false);
  await mcp.call('browser_emulate', { tabId, action: 'reset', reset: ['network'] });
  assert.equal(await fetchFixture(), true);
}

async function run(context) {
  const { openFixture, mcp, waitFor } = context;
  const tab = await openFixture('/emulation');
  const { tabId, page } = tab;
  const outside = await openFixture('/emulation');
  const original = await measurements(outside.page);
  const args = {
    tabId,
    action: 'set',
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
    touch: { enabled: true, maxTouchPoints: 2 },
    geolocation: { latitude: 48.8566, longitude: 2.3522, accuracy: 10 },
    timezone: 'Europe/Paris',
    locale: 'fr-FR',
    media: { features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
    cpuSlowdown: 2,
  };
  await assertOutcome(mcp, { name: 'browser_emulate', args }, ({ active, applied, failures }) => {
    assert.ok(active, JSON.stringify(failures));
    assert.equal(failures, undefined);
    assert.ok(applied.includes('geolocation'), 'the Chrome adapter accepted the location override');
  });
  await waitFor(async () => (await measurements(page)).width === 390, 'the emulated viewport');
  const { narrow, dark, touch, timezone, locale } = await measurements(page);
  assert.deepEqual({ narrow, dark, touch, timezone }, { narrow: true, dark: true, touch: 2, timezone: 'Europe/Paris' });
  context.note(`Intl reports ${locale} with the locale override applied.`);
  assert.deepEqual(await measurements(outside.page), original);
  await mcp.call('browser_click', { tabId, selector: '#device-input' });
  await mcp.call('browser_keyboard', { tabId, text: 'device fixture' });
  assert.equal(await page.evaluate('document.querySelector("#device-input").value'), 'device fixture');
  const screenshot = await mcp.callRaw('browser_screenshot', { tabId });
  assert.equal(screenshot.isError, undefined);
  await offline(context, tab);
  await page.evaluate('document.body.dataset.beforeEmulationReload = "true"');
  await mcp.call('browser_history', { tabId, direction: 'reload' });
  await waitFor(async () => {
    const reloaded = await page.evaluate(
      'document.readyState === "complete" && !document.body.dataset.beforeEmulationReload',
    );
    return reloaded && (await measurements(page)).dark;
  }, 'media emulation after reload');
  assert.match((await measurements(page)).locale, /^fr(?:-|$)/i, 'the locale override survives reload');
  assert.equal((await mcp.call('browser_emulate', { tabId, action: 'reset' })).active, false);
  await waitFor(async () => (await measurements(page)).width === original.width, 'reset viewport');
}

export const emulation = {
  id: 'emulation',
  title: 'Apply and restore Chrome device and environment emulation',
  browsers: ['chrome'],
  dpr: [1],
  run,
};
