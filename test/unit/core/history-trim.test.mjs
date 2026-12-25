import assert from 'node:assert/strict';
import test from 'node:test';
import { historyBudget, trimCursor, trimMessages } from '../../../src/core/history-trim.js';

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
