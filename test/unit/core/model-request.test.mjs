import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { requestModel } from '../../../src/core/model-request.js';

const url = new URL('https://model.example.test');
const abort = () => new AbortController();
const deadline = { message: 'The model provider stopped responding.' };

function clock() {
  const tasks = new Map();
  let next = 0;
  return {
    tasks,
    setTimer(callback, delay) {
      tasks.set(++next, { callback, delay });
      return next;
    },
    clearTimer: (id) => tasks.delete(id),
    duration: () => tasks.values().next().value.delay,
    expire() {
      assert.equal(tasks.size, 1);
      tasks.values().next().value.callback();
    },
  };
}

function waitForAbort(signal, fail) {
  signal.addEventListener('abort', () => fail(signal.reason), { once: true });
}

test('model transport bounds silence before headers, distinguishes Stop, and clears its timer', async () => {
  const timers = clock();
  const controller = abort();
  const fetcher = (_url, { signal }) => new Promise((_, reject) => waitForAbort(signal, reject));
  const request = () => requestModel(url, { signal: controller.signal }, { ...timers, fetcher });
  const silent = request();
  assert.equal(timers.duration(), 3_600_000);
  timers.expire();
  await assert.rejects(silent, deadline);
  assert.equal(timers.tasks.size, 0);

  const stopped = request();
  controller.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  assert.equal(timers.tasks.size, 0);
});

test('model transport resets the idle deadline after headers and each chunk, including split UTF-8', async () => {
  const timers = clock();
  const bytes = new TextEncoder().encode('{"answer":"é"}');
  let stream;
  const fetcher = async (_url, { signal }) =>
    new Response(
      new ReadableStream({
        start(controller) {
          stream = controller;
          waitForAbort(signal, (reason) => stream.error(reason));
        },
      }),
    );
  const run = (signal = abort().signal) => requestModel(url, { signal }, { ...timers, fetcher });
  const waitForCycle = async (previous) => {
    await setImmediate();
    assert.equal(timers.tasks.size, 1);
    assert.notEqual(timers.tasks.keys().next().value, previous);
    assert.equal(timers.duration(), 900_000);
    return timers.tasks.keys().next().value;
  };
  const complete = run();
  const headers = await waitForCycle(1);
  // The first byte of the two-byte character crosses the chunk boundary.
  const split = bytes.indexOf(0xc3) + 1;
  stream.enqueue(bytes.slice(0, split));
  await waitForCycle(headers);
  stream.enqueue(bytes.slice(split));
  stream.close();
  assert.deepEqual(await complete, { answer: 'é' });
  assert.equal(timers.tasks.size, 0);

  const stalled = run();
  await setImmediate();
  timers.expire();
  await assert.rejects(stalled, deadline);

  const controller = abort();
  const stopped = run(controller.signal);
  await setImmediate();
  controller.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  assert.equal(timers.tasks.size, 0);
});

test('model transport reports errors without echoed server text or credentials', async () => {
  const run = (fetcher) => requestModel(url, { signal: abort().signal }, { fetcher });
  await assert.rejects(
    run(() => Promise.reject(new Error('fixture-private-key'))),
    {
      message: 'Could not reach the model provider.',
    },
  );
  const broken = new Response(
    new ReadableStream({ start: (stream) => stream.error(new Error('fixture-private-key')) }),
  );
  await assert.rejects(
    run(async () => broken),
    { message: 'Could not read the model provider reply.' },
  );
  for (const body of [null, 'fixture-private-key']) {
    await assert.rejects(
      run(async () => new Response(body)),
      { message: 'The model provider returned invalid JSON.' },
    );
  }
});

test('model transport uses browser fetch and timers when no options are supplied', async (t) => {
  const fetcher = t.mock.method(globalThis, 'fetch', async () => Response.json({ answer: 'fixture default' }));
  const data = await requestModel(url, { signal: abort().signal });
  assert.deepEqual(data, { answer: 'fixture default' });
  assert.equal(fetcher.mock.callCount(), 1);
});

test('model transport joins an event stream into one reply', async () => {
  const body = 'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const reply = await requestModel(url, { signal: abort().signal }, { fetcher: async () => new Response(body) });
  assert.deepEqual(reply, { choices: [{ message: { role: 'assistant', content: 'Done.' } }] });
});

test('a refusal whose reason cannot be read is not taken for too long a request', async () => {
  const broken = new ReadableStream({ pull: (stream) => stream.error(new Error('reset')) });
  const fetcher = async () => new Response(broken, { status: 400 });
  await assert.rejects(requestModel(url, { signal: abort().signal }, { fetcher }), {
    message: /HTTP 400/,
    tooLarge: false,
  });
});
