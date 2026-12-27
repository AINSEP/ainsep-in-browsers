import assert from 'node:assert/strict';
import { test } from 'node:test';
import { model, outputTokens, turns } from '../../e2e/real-ai/config.mjs';
import { status } from '../../e2e/real-ai/options.mjs';
import { createProviderGuard } from '../../e2e/real-ai/provider-guard.mjs';
import providerPlugin from '../../e2e/real-ai/provider-plugin.mjs';

const key = 'fixture-credential';
const placeholder = 'http://127.0.0.1:1/chat/completions';
const requestInit = {
  body: JSON.stringify({ model, stream: true, messages: [], fallback: 'alternate', max_tokens: 99_999 }),
};
const sse = (...events) =>
  new Response([...events.map((event) => `data: ${JSON.stringify(event)}`), 'data: [DONE]', ''].join('\r\n\r\n'), {
    headers: { 'Content-Type': 'text/event-stream', Authorization: 'Bearer transport-header' },
  });
const text = (content) => ({ model, choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] });

function guard(request) {
  const records = [];
  let exits = 0;
  const fetch = createProviderGuard({
    model,
    key,
    request,
    record: (value) => records.push(value),
    stop: () => exits++,
  });
  return { fetch, records, exits: () => exits };
}

test('provider guard constrains routing, tool exposure, token budget and headers', async () => {
  let requested;
  const { fetch, records, exits } = guard(async (url, init) => {
    requested = { url, ...init };
    return sse(text(`echo ${key} Authorization: Bearer upstream-token`));
  });
  const result = await fetch(placeholder, requestInit);
  assert.equal(requested.url, 'https://api.subq.ai/v1/chat/completions');
  assert.equal(requested.method, 'POST');
  assert.equal(requested.redirect, 'error');
  assert.ok(requested.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(requested.body), { model, stream: true, messages: [], max_tokens: outputTokens });
  assert.deepEqual(requested.headers, { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` });
  assert.equal(result.headers.get('Authorization'), null);
  const response = await result.text();
  assert.ok(response.includes('echo [redacted] Authorization: [redacted]'));
  assert.equal(response.includes(key) || response.includes('upstream-token'), false);
  assert.deepEqual(records, [{ models: [model] }]);
  assert.equal(exits(), 0);
});

test('provider guard terminates on rate limits, empty replies, model changes and blocked tool names', async () => {
  const cases = [
    [() => new Response('rate limit', { status: 429 }), status.rate, []],
    [() => sse({ model, choices: [] }), status.empty, [model]],
    [() => sse({ ...text('ok'), model: 'unexpected-model' }), status.assertion, ['unexpected-model']],
    [() => sse({ ...text('ok'), model: undefined }), status.assertion, []],
    [() => sse({ model, error: { code: 'rate_limit_exceeded' } }), status.rate, [model]],
    [
      () => sse({ model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'bash' } }] } }] }),
      status.policy,
      [model],
    ],
  ];
  for (const [response, expected, models] of cases) {
    let requests = 0;
    const { fetch, records, exits } = guard(async () => {
      requests++;
      return response();
    });
    await assert.rejects(fetch(placeholder, requestInit));
    assert.equal(records.at(-1).status, expected);
    assert.deepEqual(records.find((record) => record.models)?.models ?? [], models);
    await assert.rejects(fetch(placeholder, requestInit), /already stopped/u);
    assert.equal(exits(), 1);
    assert.equal(requests, 1);
  }
});

test('provider guard rejects an alternate model and a built-in tool before network access', async () => {
  for (const extra of [{ model: 'other-model' }, { tools: [{ type: 'function', function: { name: 'task' } }] }]) {
    const { fetch, records, exits } = guard(() => assert.fail('A prohibited request reached the transport.'));
    await assert.rejects(
      fetch(placeholder, {
        body: JSON.stringify({ model, stream: true, ...extra }),
      }),
      /outside the configured model or tools/u,
    );
    assert.equal(records.at(-1).status, status.policy);
    assert.equal(exits(), 1);
  }
});

test('provider guard reassembles a streamed MCP tool name and caps provider calls', async () => {
  const chunk = (name) => ({
    model,
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name } }] } }],
  });
  let requests = 0;
  const { fetch, records } = guard(async () => {
    requests++;
    return sse(chunk('ainsep_browser_'), chunk('open'), text(''));
  });
  for (let i = 0; i < turns; i++) {
    const messages = Array.from({ length: i }, () => ({ role: 'tool' }));
    await fetch(placeholder, { body: JSON.stringify({ model, stream: true, messages }) });
  }
  await assert.rejects(fetch(placeholder, requestInit), /call budget/u);
  assert.equal(requests, 5);
  assert.equal(records.at(-1).status, status.policy);
});

test('OpenCode plugin installs the guard only on the SubQ provider', async () => {
  const hooks = await providerPlugin({}, { model, audit: '/unused-provider-audit' });
  const settings = { provider: { subq: { options: {} }, other: { options: {} } } };
  hooks.config(settings);
  assert.equal(typeof settings.provider.subq.options.fetch, 'function');
  assert.deepEqual(settings.provider.other.options, {});
});

test('provider guard will not retry the same OpenCode turn', async () => {
  let requests = 0;
  const { fetch, records } = guard(async () => {
    requests++;
    return sse(text('ok'));
  });
  await fetch(placeholder, requestInit);
  await assert.rejects(fetch(placeholder, requestInit), /retried or sent an unexpected tool history/u);
  assert.equal(requests, 1);
  assert.equal(records.at(-1).status, status.assertion);
});
