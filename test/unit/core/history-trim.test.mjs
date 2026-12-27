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
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value));

const openaiImage = (data) => ({ type: 'image_url', image_url: { url: data } });
const anthropicImage = (data) => ({ type: 'image', source: { data } });
const geminiImage = (data) => ({ inlineData: { mimeType: 'image/png', data } });

test('the budget is shared once many windows hold chats', () => {
  assert.equal(historyBudget(1), 4_000_000);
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

test('over-budget history retains the recent screenshots that fit, in each provider shape', () => {
  const images = ['one', 'two', 'three'].map((label) => label.repeat(140));
  const result = (part) => ({ type: 'tool_result', tool_use_id: 'a', content: [part] });
  const anthropic = [{ role: 'user', content: images.map((data) => result(anthropicImage(data))) }];
  const openai = [{ role: 'user', content: images.map(openaiImage) }];
  const gemini = [{ role: 'user', parts: images.map(geminiImage) }];
  const expectedAnthropic = [
    {
      role: 'user',
      content: [
        result({ type: 'text', text: removed }),
        ...images.slice(1).map((data) => result(anthropicImage(data))),
      ],
    },
  ];
  const expectedOpenai = [
    { role: 'user', content: [{ type: 'text', text: removed }, ...images.slice(1).map(openaiImage)] },
  ];
  const expectedGemini = [{ role: 'user', parts: [{ text: removed }, ...images.slice(1).map(geminiImage)] }];
  assert.deepEqual(trimMessages(anthropic, jsonBytes(expectedAnthropic)), expectedAnthropic);
  assert.deepEqual(trimMessages(openai, jsonBytes(expectedOpenai)), expectedOpenai);
  assert.deepEqual(trimMessages(gemini, jsonBytes(expectedGemini)), expectedGemini);
  assert.equal(trimMessages(openai, roomy), openai, 'history within the budget keeps every screenshot');
});

test('dropping thinking preserves assistant text and message positions', () => {
  const thinking = { type: 'thinking', thinking: long, signature: 'sig' };
  const messages = [
    { role: 'assistant', content: [thinking, { type: 'text', text: 'Seen' }] },
    { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'hidden' }] },
    { role: 'assistant', content: null },
  ];
  const expected = [
    { role: 'assistant', content: [{ type: 'text', text: 'Seen' }] },
    { role: 'assistant', content: [{ type: 'text', text: removed }] },
    { role: 'assistant', content: null },
  ];
  assert.deepEqual(trimMessages(messages, jsonBytes(expected)), expected);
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

test('the run cursor keeps the screenshots of its latest twenty waiting results', () => {
  const image = (data) => ({ mimeType: 'image/png', data });
  const labels = Array.from({ length: 21 }, (_, index) => `shot ${index}`);
  const results = labels.map((data) => ({ id: data, output: { image: image(data) } }));
  const cursor = { messages: [], results: [...results, { id: 'text', output: { text: 'page' } }, { id: 'old' }] };
  const trimmed = trimCursor(cursor, roomy).results;
  assert.deepEqual(
    trimmed.map(({ output }) => output?.image?.data),
    [undefined, ...labels.slice(1), undefined, undefined],
  );
  assert.equal(cursor.results[0].output.image.data, 'shot 0');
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

test('assistant and intermediate text are compacted before a latest prompt that fits on its own', () => {
  const prompt = { role: 'user', content: `Read this closely: ${'question '.repeat(15)}` };
  const update = { role: 'user', content: [{ type: 'text', text: long }] };
  const reply = { role: 'assistant', content: long };
  const expected = [prompt, { ...update, content: [{ type: 'text', text: removed }] }, { ...reply, content: removed }];
  assert.deepEqual(trimMessages([prompt, update, reply], jsonBytes(expected)), expected);
});

test('a prompt that alone exceeds the budget retains a prefix in both provider shapes', () => {
  const text = `Start here: ${'界💡'.repeat(100)}`;
  const formats = [
    { prompt: { role: 'user', content: text }, read: ({ content }) => content },
    { prompt: { role: 'user', parts: [{ text }] }, read: ({ parts }) => parts[0].text },
  ];
  for (const { prompt, read } of formats) {
    const [trimmed] = trimMessages([prompt], 128);
    const prefix = read(trimmed);
    assert.ok(prefix.startsWith('Start here: '));
    assert.ok(text.startsWith(prefix));
    assert.ok(jsonBytes([trimmed]) <= 128);
    assert.equal(prefix.isWellFormed(), true);
  }
});

test('a screenshot in the kept turn has room left by discarded turns', () => {
  const screenshot = openaiImage('new'.repeat(70));
  const kept = [
    { role: 'user', content: 'Show the current page' },
    { role: 'assistant', content: 'Here it is' },
    { role: 'user', content: [{ type: 'text', text: 'Page screenshot' }, screenshot] },
  ];
  const messages = [
    { role: 'user', content: 'Old request' },
    { role: 'assistant', content: long },
    { role: 'user', content: [openaiImage('old'.repeat(70))] },
    ...kept,
  ];
  assert.deepEqual(trimMessages(messages, jsonBytes(kept)), kept);
});

test('remove thinking before dropping turns and retain the assistant that only thought', () => {
  const old = { role: 'user', content: 'Earlier question' };
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] };
  const current = { role: 'user', content: 'Current question' };
  const thinkingOnly = { role: 'assistant', content: [{ type: 'redacted_thinking', data: long }] };
  const messages = [
    old,
    { ...reply, content: [{ type: 'thinking', thinking: long, signature: 'sig' }, ...reply.content] },
    current,
    thinkingOnly,
  ];
  const expected = [old, reply, current, { ...thinkingOnly, content: [{ type: 'text', text: removed }] }];
  assert.deepEqual(trimMessages(messages, jsonBytes(expected)), expected);
  assert.equal(trimMessages(messages, roomy), messages, 'keep the original thinking when the history fits');
});

test('a result that is shorter than its omission marker stays in history and in the cursor', () => {
  const prompt = { role: 'user', content: 'Look' };
  const openai = { role: 'tool', tool_call_id: 'a', content: 'OK' };
  const shortBlock = { type: 'tool_result', tool_use_id: 'b', content: 'OK' };
  const anthropic = {
    role: 'user',
    content: [shortBlock, { type: 'tool_result', tool_use_id: 'c', content: long }],
  };
  const shortPart = { functionResponse: { name: 'read', response: {} } };
  const gemini = { role: 'user', parts: [shortPart, { functionResponse: { name: 'read', response: { text: long } } }] };
  const [, shortReply, blocks, parts] = trimMessages([prompt, openai, anthropic, gemini], 0);
  assert.deepEqual(shortReply, openai);
  assert.deepEqual(blocks.content[0], shortBlock);
  assert.deepEqual(parts.parts[0], shortPart);

  const short = { id: 'first', output: {} };
  const large = { id: 'second', output: { text: long } };
  assert.deepEqual(trimCursor({ messages: [], results: [short, large] }, 0).results, [
    short,
    { ...large, output: { note: removed } },
  ]);
});

test('cursor history budgets include the state and step needed to resume', () => {
  const old = [
    { role: 'user', content: 'Before' },
    { role: 'assistant', content: 'Done earlier' },
  ];
  const latest = [{ role: 'user', content: 'Current request' }];
  const calls = [{ id: 'pending', args: { query: long } }];
  const state = { pending: true };
  const expected = { ...state, messages: latest, step: { calls } };
  const cursor = { ...state, messages: [...old, ...latest], step: { calls, text: long } };
  const trimmed = trimCursor(cursor, jsonBytes(expected));
  assert.deepEqual(trimmed, expected);
});

test('cursor result budgets include the state and step needed to resume', () => {
  const calls = [{ id: 'finished', args: { query: long } }];
  const results = [{ id: 'finished', output: { text: long } }];
  const cursor = { pending: true, messages: [{ role: 'user', content: 'Read' }], step: { calls }, results };
  const expected = { ...cursor, results: [{ id: 'finished', output: { note: removed } }] };
  assert.deepEqual(trimCursor(cursor, jsonBytes(expected)), expected);
});

test('transcripts share a byte budget across windows and keep the latest prompt with its replies', () => {
  assert.equal(transcriptBudget(1), 1_000_000);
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
