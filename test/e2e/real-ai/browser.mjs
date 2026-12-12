import assert from 'node:assert/strict';
import { chromePage } from '../scenarios/chrome.mjs';
import { initialState, readFixture } from './fixture.mjs';

async function resume(page) {
  await page.command('Network.enable');
  await page.command('Page.enable');
  // Pause before the network load, as well as checking the observed request event.
  await page.command('Fetch.enable');
  await page.command('Runtime.runIfWaitingForDebugger');
}

function inspectPage(event, { page, url, violate, fail }) {
  const { method, params } = event;
  if (method === 'Fetch.requestPaused') {
    if (params.request.url !== url || params.request.method !== 'GET')
      return violate('Chrome tried to load a non-fixture request.');
    page.command('Fetch.continueRequest', { requestId: params.requestId }).catch(fail);
  }
  if (method === 'Network.requestWillBeSent' && params.request.url !== url) {
    violate('Chrome observed a non-fixture request.');
  }
  if (method === 'Page.frameNavigated' && (params.frame.url !== url || params.frame.parentId)) {
    violate('Chrome navigated away from the fixture or opened a subframe.');
  }
  if (method === 'Page.navigatedWithinDocument' && params.url !== url) {
    violate('Chrome changed the fixture URL.');
  }
}

export function browserContainment({ url, runtime, violate, fail }) {
  const pages = new Map();
  const sessions = new Map();
  let send;
  let initial;
  let agent;
  let openAllowed = false;

  function identify(info) {
    if (info.type === 'iframe') return violate('Chrome created a subframe.');
    if (info.type !== 'page' || info.targetId === initial || info.targetId === agent) return;
    if (!openAllowed || agent || info.openerId) return violate('Chrome created an unexpected tab.');
    if (!['', 'about:blank', url].includes(info.url)) return violate('Chrome created a non-fixture tab.');
    agent = info.targetId;
  }

  function onEvent(event) {
    if (!send || runtime.signal.aborted) return;
    const { method, params, sessionId } = event;
    if (method === 'Target.targetCreated') identify(params.targetInfo);
    if (method === 'Target.attachedToTarget') {
      identify(params.targetInfo);
      if (runtime.signal.aborted) return;
      const page = chromePage(send, params.sessionId);
      sessions.set(params.sessionId, page);
      resume(page).then(() => pages.set(params.targetInfo.targetId, page), fail);
    }
    const page = sessions.get(sessionId);
    if (page) inspectPage(event, { page, url, violate, fail });
  }

  return {
    arm: async (command) => {
      initial = await startupTab(command);
      send = command;
      await armBrowser(command, { initial, pages, runtime, url });
    },
    onEvent,
    allowOpen: () => {
      openAllowed = true;
    },
    agentPage: () => readyPage(runtime, () => pages.get(agent), { url, label: 'the model-opened fixture' }),
  };
}

async function readyPage(runtime, getPage, { url, label }) {
  return runtime.waitFor(async () => {
    const page = getPage();
    if (
      page &&
      (await page.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`))
    ) {
      return page;
    }
  }, label);
}

async function startupTab(send) {
  const { targetInfos } = await send('Target.getTargets');
  const tabs = targetInfos.filter((target) => target.type === 'page');
  assert.equal(tabs.length, 1, 'Expected one disposable Chrome startup tab.');
  assert.equal(tabs[0].url, 'about:blank', 'Expected a blank Chrome startup tab.');
  return tabs[0].targetId;
}

async function armBrowser(send, { initial, pages, runtime, url }) {
  await send('Target.setDiscoverTargets', { discover: true });
  // Pause new page targets before their first request, including the model's browser_open target.
  await send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: 'page' }],
  });
  const getPage = () => pages.get(initial);
  const tab = await runtime.waitFor(getPage, 'CDP to instrument the startup tab');
  await tab.command('Page.navigate', { url });
  assert.deepEqual(
    await readFixture(await readyPage(runtime, getPage, { url, label: 'the clean preflight fixture' })),
    initialState,
  );
}
