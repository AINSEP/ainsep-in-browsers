import { callTimeout, outputTokens, toolId, turns } from './config.mjs';
import { redact, status } from './options.mjs';
import { toolNames } from './policy.mjs';

const endpoint = 'https://api.subq.ai/v1/chat/completions';
const tools = new Set(toolNames.map(toolId));
// Bound a buffered stream before it is returned to OpenCode.
const maxResponseBytes = 256 * 1024;

async function readResponse(response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > maxResponseBytes) throw new Error('SubQ exceeded the response size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

function parseEvents(text) {
  // SubQ streams Chat Completions as SSE. Decode data payloads, never headers.
  return text.split(/\r?\n\r?\n/u).flatMap((frame) => {
    const data = frame
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    const payload = data.join('\n');
    if (!payload) return [];
    return [payload === '[DONE]' ? payload : JSON.parse(payload)];
  });
}

function readCalls(events) {
  const names = new Map();
  for (const event of events) {
    for (const choice of event?.choices ?? []) {
      for (const call of choice.delta?.tool_calls ?? []) {
        const key = `${choice.index}:${call.index}`;
        names.set(key, (names.get(key) ?? '') + (call.function?.name ?? ''));
      }
    }
  }
  return [...names.values()];
}

const hasText = (events) =>
  events.some((event) =>
    event?.choices?.some(({ delta }) => typeof delta?.content === 'string' && delta.content.trim()),
  );

function inspectEvents(events, { model, record, fail }) {
  const models = [...new Set(events.map((event) => event?.model).filter((id) => typeof id === 'string' && id))];
  record({ models });
  if (models.some((id) => id !== model)) fail(status.assertion, 'SubQ reported a different model ID.');
  const error = events.find((event) => event?.error)?.error;
  if (error) {
    const rate = [429, '429', 'rate_limit_exceeded', 'rate_limit_error'].includes(error.code ?? error.type);
    fail(rate ? status.rate : status.assertion, 'SubQ returned a streaming error.');
  }
  const called = readCalls(events);
  if (!called.length && !hasText(events)) fail(status.empty, 'SubQ returned no text or tool calls.');
  if (!models.length) fail(status.assertion, 'SubQ omitted the response model ID.');
  const deniedTools = called.filter((name) => !tools.has(name));
  if (deniedTools.length) {
    record({ deniedTools });
    fail(status.policy, 'SubQ attempted a tool outside the allowlist.');
  }
}

function requestBody(init, { model, fail, turn }) {
  let body;
  try {
    body = JSON.parse(init.body);
  } catch {
    fail(status.policy, 'OpenCode sent an invalid provider request.');
  }
  if (body?.model !== model || body.stream !== true || body.tools?.some((tool) => !tools.has(tool.function?.name))) {
    fail(status.policy, 'OpenCode sent a provider request outside the configured model or tools.');
  }
  // A fresh tool response must precede each follow-up. Replays cannot trigger a retry upstream.
  const replies = Array.isArray(body.messages) && body.messages.filter(({ role }) => role === 'tool').length;
  if (replies !== turn) fail(status.assertion, 'OpenCode retried or sent an unexpected tool history.');
  // Explicitly construct the supported request fields so routing and fallback controls cannot pass through.
  return JSON.stringify({ model, stream: true, messages: body.messages, tools: body.tools, max_tokens: outputTokens });
}

function eventResponse(events, key) {
  const clean = (field, value) => {
    if (['authorization', 'x-api-key'].includes(field.toLowerCase())) return '[redacted]';
    return typeof value === 'string' ? redact(value, key) : value;
  };
  const data = events.map((event) => `data: ${event === '[DONE]' ? event : JSON.stringify(event, clean)}\n\n`).join('');
  return new Response(data, { headers: { 'Content-Type': 'text/event-stream' } });
}

export function createProviderGuard({ model, key, record, stop, request = fetch }) {
  let remaining = turns;
  let active = false;
  let stopped = false;
  function fail(kind, message) {
    stopped = true;
    record({ status: kind, message });
    stop();
    throw new Error(message);
  }
  async function guardedFetch(_url, init) {
    if (stopped) throw new Error('The provider guard already stopped this run.');
    if (active || remaining-- <= 0) fail(status.policy, 'OpenCode exceeded the provider call budget.');
    active = true;
    const body = requestBody(init, { model, fail, turn: turns - remaining - 1 });
    const signal = AbortSignal.any([AbortSignal.timeout(callTimeout), ...[init.signal].filter(Boolean)]);
    const response = await request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body,
      redirect: 'error',
      signal,
    }).catch(() => fail(status.assertion, 'SubQ request failed or timed out.'));
    if (response.status === 429) fail(status.rate, 'SubQ returned HTTP 429.');
    if (!response.ok) fail(status.assertion, `SubQ returned HTTP ${response.status}.`);
    const events = await readResponse(response)
      .then(parseEvents)
      .catch(() => fail(status.assertion, 'Could not read the SubQ event stream.'));
    inspectEvents(events, { model, record, fail });
    active = false;
    return eventResponse(events, key);
  }
  return guardedFetch;
}
