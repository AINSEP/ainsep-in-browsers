import assert from 'node:assert/strict';
import test from 'node:test';
import { providerDefaults, providerUrl, runAssistant } from '../lib/providers.js';

const screenshot = { mimeType: 'image/jpeg', data: 'Zml4dHVyZQ==' };
const response = (data) => Response.json(data);

function input(extra = {}) {
  return {
    config: { provider: 'openai', endpoint: 'http://127.0.0.1:8080/v1/chat/completions', model: 'fixture' },
    prompt: 'Read the fixture.', history: [], signal: new AbortController().signal,
    fetcher: () => assert.fail('Unexpected provider call'),
    call: () => assert.fail('Unexpected tool call'), onText() {}, onTool() {}, ...extra,
  };
}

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
  assert.throws(() => providerUrl('openai', 'https://fixture.test', 'x'.repeat(151)), /model ID/);
  assert.throws(() => providerUrl('gemini', undefined, '../fixture'), /without a path/);
  assert.equal(providerUrl('anthropic', 'https://ignored.test/', 'fixture').href, providerDefaults.anthropic);
  assert.equal(providerUrl('gemini', undefined, 'fixture-2.2').pathname, '/v1beta/models/fixture-2.2:generateContent');
});

test('Anthropic adapter delivers scoped tools and separates approved images from tool metadata', async () => {
  const requests = [];
  const observations = [];
  const used = [];
  const history = await runAssistant(input({
    config: { provider: 'anthropic', model: 'fixture', key: 'fixture-key' },
    onText: (text) => observations.push(text), onTool: (name) => used.push(name),
    async call(name, args) {
      assert.equal(name, 'browser_screenshot');
      assert.deepEqual(args, { tabId: 7 });
      return { width: 9, height: 7, image: screenshot };
    },
    async fetcher(url, init) {
      assert.equal(url.href, providerDefaults.anthropic);
      assert.equal(init.headers['x-api-key'], 'fixture-key');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) return response({ content: [
        { type: 'text', text: 'Reading the fixture.' },
        { type: 'tool_use', id: 'snapshot-1', name: 'browser_screenshot', input: { tabId: 7 } },
        { type: 'tool_use', id: 'script-1', name: 'browser_execute_script', input: {} },
      ] });
      return response({ content: [{ type: 'text', text: 'Read complete.' }] });
    },
  }));
  const tools = requests[0].tools;
  assert.ok(tools.every((tool) => typeof tool.input_schema === 'object'));
  assert.ok(tools.every(({ name }) => !['browser_request_tab', 'browser_release_tab'].includes(name)));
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

test('Gemini adapter omits internal thoughts, preserves call association, and honors Firefox tool shape', async () => {
  const sent = [];
  const texts = [];
  await runAssistant(input({
    config: { provider: 'gemini', model: 'fixture-gemini', key: 'fixture-key' }, platform: 'firefox',
    onText: (text) => texts.push(text),
    async call(name, args) {
      assert.equal(name, 'browser_snapshot');
      assert.equal(args.tabId, 2);
      return { title: 'Fixture' };
    },
    async fetcher(url, init) {
      assert.equal(url.pathname, '/v1beta/models/fixture-gemini:generateContent');
      assert.equal(init.headers['x-goog-api-key'], 'fixture-key');
      sent.push(JSON.parse(init.body));
      return response({ candidates: [{ content: { role: 'model', parts: sent.length === 1 ? [
        { text: 'Private fixture thought', thought: true },
        { functionCall: { id: 'fixture-id', name: 'browser_snapshot', args: { tabId: 2 } } },
      ] : [{ text: 'Fixture found.' }] } }] });
    },
  }));
  assert.ok(!sent[0].tools[0].functionDeclarations.some(({ name }) => name === 'browser_pointer'));
  assert.deepEqual(sent[1].contents.at(-1), { role: 'user', parts: [{ functionResponse: {
    id: 'fixture-id', name: 'browser_snapshot', response: { title: 'Fixture' },
  } }] });
  assert.deepEqual(texts, ['Fixture found.']);
  await assert.rejects(runAssistant(input({ config: { provider: 'gemini', model: 'fixture', key: 'fixture-key' },
    fetcher: async () => response({ candidates: [] }),
  })), /empty reply/);
});

test('model runs return errors for failed requests, batched overflows, and repeated tool calls', async () => {
  await assert.rejects(runAssistant(input({ config: { provider: 'anthropic', model: 'fixture' } })), /Enter an API key/);
  await assert.rejects(runAssistant(input({ fetcher: async () => response({}) })), /empty reply/);
  await assert.rejects(runAssistant(input({ fetcher: async () => new Response(null, { status: 401 }) })), /HTTP 401/);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(runAssistant(input({ signal: abort.signal })), { name: 'AbortError' });

  const tool = { id: 'fixture', type: 'function', function: { name: 'browser_list_tabs', arguments: 'no JSON' } };
  const reply = (toolCalls) => response({ choices: [{ message: { tool_calls: toolCalls } }] });
  await assert.rejects(runAssistant(input({ fetcher: async () => reply(Array(9).fill(tool)) })), /too many actions/);
  let calls = 0;
  await assert.rejects(runAssistant(input({ fetcher: async () => reply([tool]), async call(_name, args) {
    assert.equal(args, null);
    calls++;
    throw new Error('Fixture denied');
  } })), /tool step limit/);
  assert.equal(calls, 10);
});
