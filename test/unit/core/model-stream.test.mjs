import assert from 'node:assert/strict';
import test from 'node:test';
import { isEventStream, joinEventStream } from '../../../src/core/model-stream.js';

const stream = (...events) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
const unfinished = { message: 'Could not read the model provider reply.' };

test('streams are told apart from JSON replies', () => {
  assert.equal(isEventStream(': keep-alive\n\ndata: {}'), true);
  assert.equal(isEventStream('event: message_start\ndata: {}'), true);
  assert.equal(isEventStream('{"data": 1}'), false);
  assert.equal(isEventStream(''), false);
});

const delta = (index, value) => ({ type: 'content_block_delta', index, delta: value });
const start = (index, block) => ({ type: 'content_block_start', index, content_block: block });

test('message events are joined into whole content blocks', () => {
  const reply = joinEventStream(
    stream(
      { type: 'message_start', message: {} },
      start(0, { type: 'thinking', thinking: '' }),
      delta(0, { type: 'thinking_delta', thinking: 'Look.' }),
      delta(0, { type: 'signature_delta', signature: 'signed' }),
      start(1, { type: 'text', text: '' }),
      delta(1, { type: 'text_delta', text: 'Hel' }),
      delta(1, { type: 'text_delta', text: 'lo' }),
      delta(1, { type: 'citations_delta', citation: { title: 'a' } }),
      delta(1, { type: 'citations_delta', citation: { title: 'b' } }),
      delta(1, { type: 'later_delta' }),
      start(2, { type: 'tool_use', id: 'one', name: 'browser_snapshot', input: {} }),
      delta(2, { type: 'input_json_delta', partial_json: '{"tab' }),
      delta(2, { type: 'input_json_delta', partial_json: 'Id":2}' }),
      start(3, { type: 'tool_use', id: 'two', name: 'browser_list_tabs', input: {} }),
      delta(3, { type: 'input_json_delta', partial_json: '' }),
      { type: 'ping' },
      { type: 'message_stop' },
    ),
  );
  assert.deepEqual(reply.content, [
    { type: 'thinking', thinking: 'Look.', signature: 'signed' },
    { type: 'text', text: 'Hello', citations: [{ title: 'a' }, { title: 'b' }] },
    { type: 'tool_use', id: 'one', name: 'browser_snapshot', input: { tabId: 2 } },
    { type: 'tool_use', id: 'two', name: 'browser_list_tabs', input: {} },
  ]);
  assert.throws(() => joinEventStream(stream({ type: 'message_start' })), unfinished);
});

const choice = (value, finished) => ({ choices: [{ delta: value, finish_reason: finished ?? null }] });
const call = (fields) => choice({ tool_calls: [fields] });

test('chat completion chunks are joined into one message', () => {
  const reply = joinEventStream(
    stream(
      choice({ role: 'assistant', content: 'Rea' }),
      choice({ content: 'ding.' }),
      call({ index: 0, id: 'one', type: 'function', function: { name: 'first', arguments: '' } }),
      call({ index: 0, id: '', function: { name: '', arguments: '{}' } }),
      call({ index: 1, id: 'two', function: { name: 'second' }, extra_content: { signature: 's' } }),
      { choices: [], usage: {} },
      // The last chunk of some providers has no delta at all.
      { choices: [{ finish_reason: 'tool_calls' }] },
    ),
  );
  assert.deepEqual(reply.choices[0].message, {
    role: 'assistant',
    content: 'Reading.',
    tool_calls: [
      { id: 'one', type: 'function', function: { name: 'first', arguments: '{}' } },
      { id: 'two', type: 'function', function: { name: 'second', arguments: '' }, extra_content: { signature: 's' } },
    ],
  });
});

test('chunks without a call index start a new call for each new ID', () => {
  const reply = joinEventStream(
    stream(
      call({ function: { name: 'first', arguments: '{' } }),
      call({ function: { arguments: '}' } }),
      call({ id: 'two', function: { name: 'second', arguments: '{}' } }),
      call({ id: 'two' }),
    ) + 'data:[DONE]\n\n',
  );
  const { content, tool_calls: calls } = reply.choices[0].message;
  assert.equal(content, null);
  assert.deepEqual(
    calls.map(({ function: part }) => [part.name, part.arguments]),
    [
      ['first', '{}'],
      ['second', '{}'],
    ],
  );
});

test('a finished stream with no choice is an empty reply, and an unfinished one fails', () => {
  assert.deepEqual(joinEventStream('data: [DONE]\n\n'), { choices: [] });
  assert.throws(() => joinEventStream(stream(choice({ content: 'Half' }))), unfinished);
  assert.throws(() => joinEventStream('data: {"private'), unfinished);
  for (const event of [{ error: { message: 'fixture-private-key' } }, { type: 'error' }]) {
    assert.throws(() => joinEventStream(stream(event)), { message: 'The model provider could not finish the reply.' });
  }
});

const candidate = (parts, finishReason) => ({ candidates: [{ content: { role: 'model', parts }, finishReason }] });

test('generated content chunks are joined as a non-streaming reply holds them', () => {
  const functionCall = { id: 'one', name: 'first', args: {} };
  const reply = joinEventStream(
    stream(
      candidate([{ text: 'Thin', thought: true }]),
      candidate([{ text: 'king', thought: true }]),
      candidate([{ text: 'Hel' }]),
      candidate([{ text: 'lo' }]),
      candidate([{ text: '', thoughtSignature: 'signed' }]),
      candidate([{ text: 'After.' }]),
      candidate([{ functionCall }]),
      candidate([{ text: 'Last.' }], 'STOP'),
    ),
  );
  assert.deepEqual(reply.candidates[0].content, {
    role: 'model',
    parts: [
      { text: 'Thinking', thought: true },
      { text: 'Hello', thoughtSignature: 'signed' },
      { text: 'After.' },
      { functionCall },
      { text: 'Last.' },
    ],
  });
});

test('a blocked or empty generated reply stays empty, and a cut one fails', () => {
  assert.deepEqual(joinEventStream(stream({ promptFeedback: { blockReason: 'SAFETY' } })), { candidates: [] });
  const bare = { candidates: [{ content: { parts: [{ text: 'a' }] }, finishReason: 'STOP' }] };
  assert.equal(joinEventStream(stream(bare)).candidates[0].content.role, 'model');
  assert.deepEqual(joinEventStream(stream({ candidates: [{ finishReason: 'STOP' }] })), { candidates: [] });
  assert.throws(() => joinEventStream(stream(candidate([{ text: 'Half' }]))), unfinished);
});
