import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserContainment } from '../../e2e/real-ai/browser.mjs';
import { initialState } from '../../e2e/real-ai/fixture.mjs';

const url = 'http://127.0.0.1:49200/open-and-click';
const other = 'http://127.0.0.1:49201/open-and-click';
const startup = { type: 'page', url: 'about:blank', targetId: 'startup' };
const agent = { type: 'page', url, targetId: 'agent' };
const sessionId = 'fixture-session';

async function contain() {
  const controller = new AbortController();
  const commands = [];
  const violation = [];
  const runtime = {
    signal: controller.signal,
    async waitFor(check) {
      for (let i = 0; i < 20; i++) {
        const value = await check();
        if (value) return value;
      }
      assert.fail('The fake CDP page was not ready.');
    },
  };
  const browser = browserContainment({
    url,
    runtime,
    violate: (message) => {
      violation.push(message);
      controller.abort(new Error(message));
    },
    fail: (error) => assert.fail(error.message),
  });
  async function command(method, params, envelope) {
    commands.push({ method, params, envelope });
    if (method === 'Target.getTargets') return { targetInfos: [startup] };
    if (method === 'Target.setAutoAttach') {
      browser.onEvent({ method: 'Target.attachedToTarget', params: { targetInfo: startup, sessionId } });
    }
    if (method === 'Runtime.evaluate') {
      return { result: { value: params.expression.includes('#note') ? initialState : true } };
    }
    return {};
  }
  await browser.arm(command);
  return { browser, violation, commands };
}

test('CDP preflight attaches before navigating and allows a single agent-opened fixture target', async () => {
  const { browser, violation, commands } = await contain();
  assert.deepEqual(
    commands.slice(0, 8).map(({ method }) => method),
    [
      'Target.getTargets',
      'Target.setDiscoverTargets',
      'Target.setAutoAttach',
      'Network.enable',
      'Page.enable',
      'Fetch.enable',
      'Runtime.runIfWaitingForDebugger',
      'Page.navigate',
    ],
  );
  browser.allowOpen();
  browser.onEvent({ method: 'Target.targetCreated', params: { targetInfo: agent } });
  browser.onEvent({ method: 'Target.attachedToTarget', params: { targetInfo: agent, sessionId: 'agent-session' } });
  await browser.agentPage();
  assert.deepEqual(violation, []);
  browser.onEvent({ method: 'Target.targetCreated', params: { targetInfo: { ...agent, targetId: 'extra' } } });
  assert.deepEqual(violation, ['Chrome created an unexpected tab.']);
});

test('CDP rejects out-of-scope requests and navigations during the run', async () => {
  const events = [
    { method: 'Network.requestWillBeSent', params: { request: { url: other } } },
    { method: 'Fetch.requestPaused', params: { request: { url, method: 'POST' } } },
    { method: 'Page.frameNavigated', params: { frame: { url: 'chrome://settings/' } } },
    { method: 'Page.frameNavigated', params: { frame: { url, parentId: 'parent' } } },
    { method: 'Page.navigatedWithinDocument', params: { url: url + '#fragment' } },
  ];
  for (const event of events) {
    const { browser, violation, commands } = await contain();
    browser.onEvent({ ...event, sessionId });
    assert.equal(violation.length, 1);
    assert.equal(
      commands.some(({ method }) => method === 'Fetch.continueRequest'),
      false,
    );
  }
});
