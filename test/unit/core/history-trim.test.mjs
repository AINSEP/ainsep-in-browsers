import assert from 'node:assert/strict';
import test from 'node:test';
import {
  historyBudget,
  transcriptBudget,
  trimCursor,
  trimMessages,
  trimTranscript,
} from '../../../src/core/history-trim.js';

const removed = '[Removed to save space]';
const long = 'x'.repeat(500);
const roomy = 100_000;

const openaiImage = (data) => ({ type: 'image_url', image_url: { url: data } });
const anthropicImage = (data) => ({ type: 'image', source: { data } });
const geminiImage = (data) => ({ inlineData: { mimeType: 'image/png', data } });

test('the budget is shared once many windows hold chats', () => {
  assert.equal(historyBudget(1), 1_000_000);
  assert.equal(historyBudget(8), 500_000);
});

test('a conversation within its budget is saved exactly as it is', () => {
  const messages = [
    { role: 'user', content: 'Look' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 'sig' }] },
    { role: 'user', content: [openaiImage('one'), openaiImage('two')] },
  ];
  assert.equal(trimMessages(messages, roomy), messages);
});

test('only the latest two screenshots stay, in each provider shape', () => {
  const result = (data) => ({ type: 'tool_result', tool_use_id: data, content: [anthropicImage(data)] });
  const anthropic = trimMessages(
    ['one', 'two', 'three'].map((data) => ({ role: 'user', content: [result(data)] })),
    roomy,
  );
  assert.deepEqual(
    anthropic.map(({ content }) => content[0].content[0]),
    [{ type: 'text', text: removed }, anthropicImage('two'), anthropicImage('three')],
  );
  const openai = trimMessages(
    [{ role: 'user', content: [openaiImage('one'), openaiImage('two'), openaiImage('three')] }],
    roomy,
  );
  assert.deepEqual(openai[0].content, [{ type: 'text', text: removed }, openaiImage('two'), openaiImage('three')]);
  const gemini = trimMessages(
    [{ role: 'user', parts: [geminiImage('one'), geminiImage('two'), geminiImage('three')] }],
    roomy,
  );
  assert.deepEqual(gemini[0].parts, [{ text: removed }, geminiImage('two'), geminiImage('three')]);
});

test('an edited conversation leaves out every thinking block', () => {
  const thinking = { type: 'thinking', thinking: 'hm', signature: 'sig' };
  const messages = [
    { role: 'user', content: [anthropicImage('one'), anthropicImage('two'), anthropicImage('three')] },
    { role: 'assistant', content: [thinking, { type: 'text', text: 'Seen' }] },
    { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'hidden' }] },
    { role: 'assistant', content: null },
  ];
  assert.deepEqual(trimMessages(messages, roomy).slice(1), [
    { role: 'assistant', content: [{ type: 'text', text: 'Seen' }] },
    { role: 'assistant', content: null },
  ]);
});

test('the oldest whole turns go first', () => {
  const turn = (prompt) => [
    prompt,
    { role: 'assistant', content: long },
    { role: 'user', content: [{ type: 'text', text: 'Screenshots' }] },
    { role: 'user', parts: [{ functionResponse: { name: 'read', response: {} } }] },
    { role: 'user', parts: [{ text: 'Screenshots' }, { text: 'more' }] },
  ];
  const openai = turn({ role: 'user', content: 'First' });
  const gemini = turn({ role: 'user', parts: [{ text: 'Second' }] });
  const latest = turn({ role: 'user', content: 'Third' });
  assert.deepEqual(trimMessages([...openai, ...gemini, ...latest], 1700), [...gemini, ...latest]);
  assert.deepEqual(trimMessages([...openai, ...gemini, ...latest], 900), latest);
});

test('one long turn gives up its oldest tool results and keeps each call answered', () => {
  const prompt = { role: 'user', content: 'Read everything' };
  const openai = { role: 'tool', tool_call_id: 'a', content: long };
  const anthropic = {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'b', content: long },
      { type: 'text', text: 'kept' },
    ],
  };
  const gemini = {
    role: 'user',
    parts: [{ functionResponse: { id: 'c', name: 'read', response: { text: long } } }, { text: 'kept' }],
  };
  const messages = [prompt, openai, anthropic, gemini, { role: 'tool', tool_call_id: 'd', content: 'recent' }];
  const [first, ...rest] = trimMessages(messages, 500);
  assert.deepEqual(first, prompt);
  assert.deepEqual(rest, [
    { role: 'tool', tool_call_id: 'a', content: removed },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'b', content: removed },
        { type: 'text', text: 'kept' },
      ],
    },
    {
      role: 'user',
      parts: [{ functionResponse: { id: 'c', name: 'read', response: { note: removed } } }, { text: 'kept' }],
    },
    { role: 'tool', tool_call_id: 'd', content: 'recent' },
  ]);
});

test('the run cursor keeps the screenshots of its latest two waiting results', () => {
  const image = (data) => ({ mimeType: 'image/png', data });
  const results = ['one', 'two', 'three'].map((data) => ({ id: data, output: { image: image(data) } }));
  const cursor = { messages: [], results: [...results, { id: 'text', output: { text: 'page' } }, { id: 'old' }] };
  const trimmed = trimCursor(cursor, roomy).results;
  assert.deepEqual(
    trimmed.map(({ output }) => output?.image?.data),
    [undefined, 'two', 'three', undefined, undefined],
  );
  assert.equal(cursor.results[0].output.image.data, 'one');
  assert.deepEqual(trimCursor({ messages: [] }, roomy), { messages: [] });
});

test('fit the newest screenshot beside the text before dropping a turn', () => {
  const old = openaiImage('old'.repeat(45));
  const recent = openaiImage('new'.repeat(45));
  const messages = [
    { role: 'user', content: 'Look' },
    { role: 'assistant', content: 'Earlier reply' },
    { role: 'user', content: [old, recent] },
  ];
  const expected = [...messages.slice(0, 2), { ...messages[2], content: [{ type: 'text', text: removed }, recent] }];
  const trimmed = trimMessages(messages, Buffer.byteLength(JSON.stringify(expected)));
  assert.deepEqual(trimmed, expected);
  assert.deepEqual(messages.at(-1).content, [old, recent]);
});

test('a giant last turn compacts its text after results and keeps each tool pair', () => {
  const call = { type: 'tool_use', id: 'tool', name: 'read', input: {} };
  const messages = [
    { role: 'user', content: 'Look' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call' }] },
    { role: 'tool', content: long, tool_call_id: 'call' },
    { role: 'assistant', content: [call, { type: 'text', text: long }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: long }] },
    { role: 'model', parts: [{ text: long }, { functionCall: { name: 'read' } }] },
    { role: 'assistant', content: long },
  ];
  const trimmed = trimMessages(messages, 600);
  assert.deepEqual(trimmed.slice(0, 2), messages.slice(0, 2));
  assert.deepEqual(trimmed[2], { ...messages[2], content: removed });
  assert.deepEqual(trimmed[3].content, [call, { type: 'text', text: removed }]);
  assert.equal(trimmed[4].content[0].content, removed);
  assert.deepEqual(trimmed[5].parts, [{ text: removed }, { functionCall: { name: 'read' } }]);
  assert.equal(trimmed[6].content, removed);
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) <= 600);
});

test('a saved in-progress step compacts large finished outputs and keeps pending calls intact', () => {
  const calls = [{ id: 'one' }, { id: 'two' }, { id: 'pending', args: { query: 'exact' } }];
  const results = [{ id: 'one' }, { id: 'two', output: { text: long } }];
  const cursor = { messages: [], results, step: { calls, text: long }, pending: true };
  assert.deepEqual(trimCursor(cursor, 128), {
    messages: [],
    results: [{ id: 'one' }, { id: 'two', output: { note: removed } }],
    step: { calls },
    pending: true,
  });
  assert.equal(cursor.results[1].output.text, long);
});

test('transcripts share a byte budget across windows and keep the latest prompt with its replies', () => {
  assert.equal(transcriptBudget(1), 250_000);
  assert.equal(transcriptBudget(8), 125_000);
  const prompt = { role: 'user', text: 'Newest prompt' };
  const previous = { role: 'assistant', text: long };
  const short = { role: 'assistant', text: 'Earlier update' };
  const latest = { role: 'assistant', text: 'Newest reply' };
  assert.deepEqual(trimTranscript([prompt, previous, short, latest], 180, 2), {
    messages: [prompt, short, latest],
    firstReply: 1,
  });
  assert.equal(trimTranscript([prompt, previous, short, latest], 180, 0).firstReply, 0);
});

test('a single very large transcript entry is still shown in compact form', () => {
  const entry = { role: 'assistant', text: '界'.repeat(200) };
  const { messages, firstReply } = trimTranscript([entry], 128, 0);
  assert.equal(firstReply, 0);
  assert.equal(messages[0].role, 'assistant');
  assert.ok(messages[0].text.endsWith(removed));
  assert.ok(Buffer.byteLength(JSON.stringify(messages)) <= 128);
});
