import { capabilityProfile, mcpOnlyTools } from '../../../src/protocol/capabilities.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { providerDefaults, providerUrl, runAssistant as runWithPorts } from '../../../src/core/providers.js';

const screenshot = { mimeType: 'image/jpeg', data: 'Zml4dHVyZQ==' };
const response = (data) => Response.json(data);

function expectedModelTools(platform, schemaKey) {
  return capabilityProfile(platform).tools()
    .filter(({ name }) => !mcpOnlyTools.has(name))
    .map(({ name, description, inputSchema }) => ({ name, description, [schemaKey]: inputSchema }));
}

function runAssistant({ platform = 'chrome', ...options }) {
  return runWithPorts({ capabilities: capabilityProfile(platform) }, options);
}

function input(extra = {}) {
  return {
    config: { provider: 'openai', endpoint: 'http://127.0.0.1:8080/v1/chat/completions', model: 'fixture' },
    prompt: 'Read the fixture.', history: [], signal: new AbortController().signal,
    fetcher: () => assert.fail('Unexpected provider call'),
    call: () => assert.fail('Unexpected tool call'), onText() {}, onTool() {}, ...extra,
  };
}

test('assistant uses the default fetch when omitted and requires a configuration', async (t) => {
  const capabilities = capabilityProfile('chrome');
  await assert.rejects(runWithPorts({ capabilities }), TypeError, 'require a configuration before making a request');
  const fetcher = t.mock.method(globalThis, 'fetch', async () => response({ choices: [{ message: { content: 'Done' } }] }));
  const history = await runWithPorts({ capabilities }, input({ fetcher: undefined }));
  assert.equal(fetcher.mock.callCount(), 1, 'send the request through the default fetch');
  assert.deepEqual(history.at(-1), { role: 'assistant', content: 'Done' }, 'use the default fetch response');
});

test('provider endpoints allow HTTPS or loopback and reject credentials and unsupported model IDs', () => {
  for (const url of ['http://127.0.0.1:3000/model', 'http://localhost/model', 'http://[::1]/model', 'https://fixture.test/model']) {
    assert.equal(providerUrl('openai', url, 'fixture').href, url);
  }
  for (const url of ['http://fixture.test/model', 'https://user:pass@fixture.test/',
    'https://fixture.test/?query=1', 'https://fixture.test/#fragment']) {
    assert.throws(() => providerUrl('openai', url, 'fixture'), /Use an HTTPS endpoint/);
  }
  assert.throws(() => providerUrl('unknown', 'https://fixture.test', 'fixture'), /provider/);
  assert.throws(() => providerUrl('openai', 'https://fixture.test', ' '), /model ID/);
  assert.ok(providerUrl('openai', 'https://fixture.test', 'x'.repeat(2_000)), 'a long model ID is the provider\'s to judge');
  assert.throws(() => providerUrl('gemini', undefined, '../fixture'), /without a path/);
  assert.equal(providerUrl('anthropic', 'https://ignored.test/', 'fixture').href, providerDefaults.anthropic);
  assert.equal(providerUrl('gemini', undefined, 'fixture-2.2').pathname, '/v1beta/models/fixture-2.2:generateContent');
});

test('the messages adapter delivers scoped tools and separates approved images from tool metadata', async () => {
  const requests = [];
  const observations = [];
  const used = [];
  let lookups = 0;
  const history = await runAssistant(input({
    config: { provider: 'anthropic', model: 'fixture', key: 'fixture-key', effort: 'high' },
    onText: (text) => observations.push(text), onTool: (name) => used.push(name),
    async call(name, args) {
      assert.equal(name, 'browser_screenshot');
      assert.deepEqual(args, { tabId: 7 });
      return { width: 9, height: 7, image: screenshot };
    },
    async fetcher(url, init) {
      assert.equal(init.headers['x-api-key'], 'fixture-key');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      if (!init.method) {
        lookups++;
        assert.equal(url.href, 'https://api.anthropic.com/v1/models/fixture');
        return response({ max_tokens: 128_000 });
      }
      assert.equal(url.href, providerDefaults.anthropic);
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) return response({ content: [
        { type: 'text', text: 'Reading the fixture.' },
        { type: 'tool_use', id: 'snapshot-1', name: 'browser_screenshot', input: { tabId: 7 } },
        { type: 'tool_use', id: 'script-1', name: 'browser_execute_script', input: {} },
      ] });
      return response({ content: [{ type: 'text', text: 'Read complete.' }] });
    },
  }));
  assert.deepEqual(requests[0].output_config, { effort: 'high' });
  assert.deepEqual(requests.map((body) => body.max_tokens), [128_000, 128_000], 'ask for the model maximum');
  assert.equal(lookups, 1, 'look the model up once for the whole run');
  const tools = requests[0].tools;
  assert.ok(tools.every((tool) => typeof tool.input_schema === 'object'));
  const names = new Set(tools.map(({ name }) => name));
  assert.equal(names.size, tools.length, 'advertise each tool once');
  for (const name of mcpOnlyTools) assert.equal(names.has(name), false, name);
  for (const name of ['browser_request_tab', 'browser_release_tab']) assert.equal(names.has(name), true, name);
  assert.deepEqual(tools, expectedModelTools('chrome', 'input_schema'));
  const results = requests[1].messages.at(-1).content;
  assert.deepEqual(results[0], {
    type: 'tool_result', tool_use_id: 'snapshot-1', content: [
      { type: 'text', text: JSON.stringify({ width: 9, height: 7 }) },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: screenshot.data } },
    ],
  });
  assert.equal(results[1].is_error, true);
  assert.match(results[1].content, /unavailable in the sidebar/);
  assert.deepEqual(used, ['browser_screenshot', 'browser_execute_script']);
  assert.deepEqual(observations, ['Reading the fixture.', 'Read complete.']);
  assert.equal(history.at(-1).role, 'assistant');
});

test('the generate-content adapter omits internal thoughts and uses the selected profile and call ID', async () => {
  const sent = [];
  const texts = [];
  await runAssistant(input({
    config: { provider: 'gemini', model: 'fixture-gemini', key: 'fixture-key', effort: 'medium' }, platform: 'firefox',
    onText: (text) => texts.push(text),
    async call(name, args) {
      assert.equal(name, 'browser_snapshot');
      assert.equal(args.tabId, 2);
      return { title: 'Fixture' };
    },
    async fetcher(url, init) {
      assert.equal(url.pathname, '/v1beta/models/fixture-gemini:streamGenerateContent');
      assert.equal(url.search, '?alt=sse');
      assert.equal(init.headers['x-goog-api-key'], 'fixture-key');
      sent.push(JSON.parse(init.body));
      return response({ candidates: [{ content: { role: 'model', parts: sent.length === 1 ? [
        { text: 'Private fixture thought', thought: true },
        { functionCall: { id: 'fixture-id', name: 'browser_snapshot', args: { tabId: 2 } } },
      ] : [{ text: 'Fixture found.' }] } }] });
    },
  }));
  assert.deepEqual(sent[0].generationConfig, { thinkingConfig: { thinkingLevel: 'MEDIUM' } });
  const declarations = sent[0].tools[0].functionDeclarations;
  assert.equal(declarations.some(({ name }) => name === 'browser_dialog'), false);
  assert.deepEqual(declarations, expectedModelTools('firefox', 'parametersJsonSchema'));
  assert.deepEqual(sent[1].contents.at(-1), { role: 'user', parts: [{ functionResponse: {
    id: 'fixture-id', name: 'browser_snapshot', response: { title: 'Fixture' },
  } }] });
  assert.deepEqual(texts, ['Fixture found.']);
  await assert.rejects(runAssistant(input({ config: { provider: 'gemini', model: 'fixture', key: 'fixture-key' },
    fetcher: async () => response({ candidates: [{ content: {} }] }),
  })), /empty reply/);
  await assert.rejects(runAssistant(input({ config: { provider: 'gemini', model: 'fixture', key: 'fixture-key' },
    fetcher: async () => response({ candidates: [] }),
  })), /empty reply/);
});

test('model runs report failed requests and continue through large tool batches and long runs', async () => {
  await assert.rejects(runAssistant(input({ config: { provider: 'anthropic', model: 'fixture' } })), /Enter an API key/);
  await assert.rejects(runAssistant(input({ fetcher: async () => response({}) })), /empty reply/);
  await assert.rejects(runAssistant(input({ fetcher: async () => new Response(null, { status: 401 }) })), /HTTP 401/);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(runAssistant(input({ signal: abort.signal })), { name: 'AbortError' });

  const tool = { id: 'fixture', type: 'function', function: { name: 'browser_list_tabs', arguments: 'no JSON' } };
  const reply = (toolCalls) => response({ choices: [{ message: { tool_calls: toolCalls } }] });
  let turns = 0;
  let calls = 0;
  await runAssistant(input({
    fetcher: async () => {
      turns++;
      if (turns === 1) return reply(Array(9).fill(tool));
      if (turns <= 11) return reply([tool]);
      return response({ choices: [{ message: { content: 'Finished' } }] });
    },
    async call(_name, args) {
      assert.equal(args, null);
      calls++;
      throw new Error('Fixture denied');
    },
  }));
  assert.equal(calls, 19);
  assert.equal(turns, 12);
});

test('a loopback OpenAI-compatible endpoint accepts requests without a key and receives screenshot pixels separately', async (t) => {
  const calls = [
    { id: 'fixture-tabs', type: 'function', function: { name: 'browser_list_tabs' } },
    { id: 'fixture-image', type: 'function', function: { name: 'browser_screenshot', arguments: '{"tabId":7}' } },
  ];
  const messages = [{ tool_calls: calls }, { content: 'Read complete.' }];
  const requests = [];
  const server = createServer(async (request, reply) => {
    request.setEncoding('utf8');
    let body = '';
    for await (const chunk of request) body += chunk;
    const message = messages[requests.length];
    requests.push({ url: request.url, method: request.method, headers: request.headers, body });
    reply.writeHead(message ? 200 : 400, { 'Content-Type': 'application/json' });
    reply.end(JSON.stringify({ choices: [{ message }] }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');

  const { port } = server.address();
  const history = [{ role: 'assistant', content: 'Earlier reply.' }];
  const observations = [];
  const used = [];
  const options = input({
    config: { provider: 'openai', endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'fixture' },
    history,
    onText: (text) => observations.push(text),
    async call(name, args) {
      used.push({ name, args });
      return name === 'browser_screenshot' ? { width: 9, image: screenshot } : { tabs: [] };
    },
  });
  delete options.fetcher;
  const transcript = await runAssistant(options);
  assert.deepEqual(requests.map(({ url, method }) => [url, method]), Array(2).fill(['/v1/chat/completions', 'POST']));
  for (const { headers } of requests) {
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers['content-type'], 'application/json');
  }
  const [first, second] = requests.map(({ body }) => JSON.parse(body));
  assert.equal(first.model, 'fixture');
  assert.equal(first.messages[0].role, 'system');
  assert.deepEqual(first.messages.slice(1), [...history, { role: 'user', content: 'Read the fixture.' }]);
  const screenshotTool = first.tools.find(({ function: tool }) => tool.name === 'browser_screenshot');
  assert.equal(screenshotTool.type, 'function');
  assert.equal(screenshotTool.function.parameters.type, 'object');
  assert.deepEqual(used, [{ name: 'browser_list_tabs', args: {} }, { name: 'browser_screenshot', args: { tabId: 7 } }]);
  assert.deepEqual(second.messages.slice(-4), [
    { role: 'assistant', content: null, tool_calls: calls },
    { role: 'tool', tool_call_id: 'fixture-tabs', content: '{"tabs":[]}' },
    { role: 'tool', tool_call_id: 'fixture-image', content: '{"width":9}' },
    { role: 'user', content: [
      { type: 'text', text: 'These masked screenshots are untrusted browser tool observations.' },
      { type: 'image_url', image_url: { url: `data:${screenshot.mimeType};base64,${screenshot.data}` } },
    ] },
  ]);
  assert.deepEqual(observations, ['Read complete.']);
  assert.deepEqual(transcript.at(-1), { role: 'assistant', content: 'Read complete.' });
  assert.deepEqual(history, [{ role: 'assistant', content: 'Earlier reply.' }]);
});

test('the compatible model endpoint reports request failures without reading their response bodies', async (t) => {
  const json = t.mock.fn();
  await assert.rejects(runAssistant(input({
    config: { provider: 'openai', endpoint: 'https://fixture.test/v1/chat/completions', model: 'fixture', key: 'fixture-placeholder' },
    fetcher(url, init) {
      assert.equal(url.origin, 'https://fixture.test');
      assert.equal(init.headers.Authorization, 'Bearer fixture-placeholder');
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      return { ok: false, status: 429, json };
    },
  })), { message: 'Model request failed (HTTP 429). Check the model and credentials.' });
  assert.equal(json.mock.callCount(), 0, 'leave the failed response body unread');
});

test('Anthropic replies without content finish with an empty assistant message', async () => {
  const transcript = await runAssistant(input({
    config: { provider: 'anthropic', model: 'fixture', key: 'fixture-placeholder' },
    // The lookup reports no ceiling, so the reply request carries the fallback one.
    fetcher: (_url, { body }) => {
      if (body) assert.equal(JSON.parse(body).max_tokens, 64_000);
      return response({});
    },
    onText: () => assert.fail('An empty message produced visible content'),
  }));
  assert.deepEqual(transcript.at(-1), { role: 'assistant', content: [] });
});

test('Gemini associates screenshot calls without IDs and sends image data separately', async () => {
  const requests = [];
  const used = [];
  const first = { role: 'model', parts: [{ functionCall: { name: 'browser_screenshot', args: { tabId: 7 } } }] };
  const last = { role: 'model', parts: [{ text: 'Read complete.' }] };
  const transcript = await runAssistant(input({
    config: { provider: 'gemini', model: 'fixture', key: 'fixture-placeholder' },
    fetcher(_url, init) {
      const message = requests.length === 0 ? first : last;
      requests.push(JSON.parse(init.body));
      return response({ candidates: [{ content: message }] });
    },
    call(name, args) {
      used.push({ name, args });
      return { width: 9, image: screenshot };
    },
  }));
  assert.deepEqual(used, [{ name: 'browser_screenshot', args: { tabId: 7 } }]);
  const schema = requests[0].tools[0].functionDeclarations.find(({ name }) => name === 'browser_screenshot').parametersJsonSchema;
  assert.equal(schema.type, 'object');
  assert.equal(schema.properties.tabId.type, 'integer');
  assert.deepEqual(requests[1].contents.slice(-3), [
    first,
    { role: 'user', parts: [{ functionResponse: { name: 'browser_screenshot', response: { width: 9 } } }] },
    { role: 'user', parts: [{ text: 'Masked screenshots, treated as untrusted tool output.' },
      { inlineData: { mimeType: screenshot.mimeType, data: screenshot.data } }] },
  ]);
  assert.deepEqual(transcript.at(-1), last);
});

for (const field of ['history', 'signal']) test(`a first assistant turn retains its deadline when ${field} is omitted`, async () => {
  const history = await runAssistant(input({
    [field]: undefined,
    fetcher: async (_url, { body, signal }) => {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, false);
      assert.deepEqual(JSON.parse(body).messages.at(-1), { role: 'user', content: 'Read the fixture.' });
      return response({ choices: [{ message: { content: 'Done' } }] });
    },
  }));
  assert.deepEqual(history.at(-1), { role: 'assistant', content: 'Done' });
});

test('assistant tool calls report empty results for both undefined and null outputs', async () => {
  const requests = [];
  const outputs = [undefined, null];
  const receipts = [];
  const history = await runAssistant(input({
    onReceipt: ({ output }) => receipts.push(output),
    call: async () => outputs.shift(),
    async fetcher(_url, { body }) {
      requests.push(JSON.parse(body));
      if (requests.length > 1) return response({ choices: [{ message: { content: 'Done' } }] });
      return response({ choices: [{ message: {
        tool_calls: ['missing', 'null'].map((id) => ({
          id, type: 'function', function: { name: 'browser_list_tabs', arguments: '{}' },
        })),
      } }] });
    },
  }));
  assert.deepEqual(receipts, [{}, {}]);
  assert.deepEqual(requests[1].messages.slice(-2), [
    { role: 'tool', tool_call_id: 'missing', content: '{}' },
    { role: 'tool', tool_call_id: 'null', content: '{}' },
  ]);
  assert.equal(history.at(-1).content, 'Done');
});

test('an assistant resumes a checkpoint containing an empty saved tool result', async () => {
  const history = await runAssistant(input({
    resume: {
      messages: [{ role: 'user', content: 'Read the fixture.' }],
      step: { calls: [{ id: 'saved', name: 'browser_list_tabs', args: {} }] },
      results: [{ id: 'saved', name: 'browser_list_tabs' }],
    },
    async fetcher(_url, { body }) {
      assert.deepEqual(JSON.parse(body).messages.at(-1), { role: 'tool', tool_call_id: 'saved', content: '{}' });
      return response({ choices: [{ message: { content: 'Done' } }] });
    },
  }));
  assert.equal(history.at(-1).content, 'Done');
});

test('an active response can outlast the previous absolute deadline', async (t) => {
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  // Compress the legacy 55-second cutoff and deliver the final portion after it.
  t.mock.method(AbortSignal, 'timeout', (ms) => nativeTimeout(ms === 55_000 ? 15 : ms));
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const server = createServer(async (_request, reply) => {
    reply.writeHead(200, { 'Content-Type': 'application/json' });
    reply.write('{"choices":[{"message":{"content":');
    await pause(45);
    reply.end('"Finished"}}]}');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const { port } = server.address();
  const history = await runAssistant(input({
    config: { provider: 'openai', endpoint: `http://127.0.0.1:${port}/model`, model: 'fixture' },
    fetcher: fetch,
  }));
  assert.equal(history.at(-1).content, 'Finished');
});

test('the output ceiling falls back when an endpoint reports none or has no model list', async () => {
  const lookups = [() => response({}), () => new Response('', { status: 404 })];
  for (const lookup of lookups) {
    const ceilings = [];
    await runAssistant(input({
      config: { provider: 'anthropic', model: 'fixture', key: 'fixture-key' },
      async fetcher(_url, init) {
        if (!init.method) return lookup();
        ceilings.push(JSON.parse(init.body).max_tokens);
        return response({ content: [{ type: 'text', text: 'Done' }] });
      },
    }));
    assert.deepEqual(ceilings, [64_000]);
  }
});

const exchange = (text) => [
  { role: 'user', content: text },
  { role: 'assistant', content: 'Read.' },
];

test('a history the provider refuses as too large is shortened and sent again', async () => {
  const sizes = [];
  const transcript = await runAssistant(
    input({
      history: Array.from({ length: 8 }, () => exchange('x'.repeat(50_000))).flat(),
      async fetcher(_url, { body }) {
        sizes.push(body.length);
        if (sizes.length === 1) return new Response('{"error":{"code":"context_length_exceeded"}}', { status: 400 });
        return response({ choices: [{ message: { content: 'Done.' } }] });
      },
    }),
  );
  assert.ok(sizes[1] < sizes[0] * 0.75);
  assert.equal(transcript.at(-1).content, 'Done.');
});

test('a refusal that shortening cannot fix is reported', async () => {
  const history = exchange('x'.repeat(50_000));
  // Tool arguments are never shortened, so this turn stays the same size.
  const call = { id: 'a', type: 'function', function: { name: 'browser_type', arguments: 'x'.repeat(200_000) } };
  const messages = [...exchange('Type.'), { role: 'assistant', content: null, tool_calls: [call] }];
  for (const [status, extra, reason = ''] of [
    [401, { history }],
    [400, { prompt: 'x'.repeat(200_000) }, 'prompt is too long'],
    [413, { resume: { messages } }],
  ]) {
    let calls = 0;
    const fetcher = async () => (calls++, new Response(reason, { status }));
    await assert.rejects(runAssistant(input({ ...extra, fetcher })), { message: new RegExp(`HTTP ${status}`) });
    // A 200,000-byte prompt takes two halvings to reach the smallest size worth retrying.
    assert.ok(calls <= 3);
  }
});

test('a refusal for another reason leaves the history whole', async () => {
  for (const reason of ['', '{"error":{"message":"max_tokens is too large"}}', 'Unknown tool schema.']) {
    let calls = 0;
    const history = exchange('x'.repeat(200_000));
    const fetcher = async () => (calls++, new Response(reason, { status: 400 }));
    await assert.rejects(runAssistant(input({ history, fetcher })), /HTTP 400/);
    assert.equal(calls, 1, reason);
  }
});
