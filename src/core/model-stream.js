// Replies are requested as server-sent events so that a long answer sends bytes while it is written. A browser
// ends a request that sends no response headers for a few minutes. The events are joined back into the shape of
// the matching non-streaming reply.

// A stream starts with a field name or a ":" keep-alive comment. A JSON reply starts with a bracket.
const eventStream = /^\s*(?:data|event|id|retry)?:/;
// Each event is one "data:" line. A space after the colon is optional.
const dataLine = /^data: ?(.*)$/gm;
const unfinished = 'Could not read the model provider reply.';

export const isEventStream = (text) => eventStream.test(text);

function parseEvent(data) {
  try {
    return JSON.parse(data);
  } catch {
    // A provider can echo credentials, so the data is not repeated in the error.
    throw new Error(unfinished);
  }
}

function events(text) {
  const all = Array.from(text.matchAll(dataLine), ([, data]) => data.trim()).filter(Boolean);
  const done = all.includes('[DONE]');
  const parsed = all.filter((data) => data !== '[DONE]').map(parseEvent);
  if (parsed.some((event) => event.error || event.type === 'error')) {
    throw new Error('The model provider could not finish the reply.');
  }
  return { parsed, done };
}

const appendBlock = {
  text_delta: (block, { text }) => (block.text += text),
  thinking_delta: (block, { thinking }) => (block.thinking += thinking),
  signature_delta: (block, { signature }) => (block.signature = (block.signature ?? '') + signature),
  citations_delta: (block, { citation }) => (block.citations = [...(block.citations ?? []), citation]),
  // Tool arguments arrive as pieces of one JSON text.
  input_json_delta: (block, { partial_json: piece }, inputs) => inputs.set(block, (inputs.get(block) ?? '') + piece),
};

const messageEvents = {
  content_block_start: ({ content }, { index, content_block: block }) => (content[index] = { ...block }),
  content_block_delta: ({ content, inputs }, { index, delta }) =>
    appendBlock[delta.type]?.(content[index], delta, inputs),
  message_stop: (state) => (state.done = true),
};

function joinMessage(parsed) {
  const state = { content: [], inputs: new Map(), done: false };
  for (const event of parsed) messageEvents[event.type]?.(state, event);
  if (!state.done) throw new Error(unfinished);
  for (const [block, input] of state.inputs) block.input = parseEvent(input || '{}');
  return { content: state.content };
}

// Some compatible servers leave out the index. A new ID then starts the next call.
function callIndex(calls, { index, id }) {
  if (index !== undefined) return index;
  if (id && id !== calls.at(-1)?.id) return calls.length;
  return Math.max(0, calls.length - 1);
}

function addCall(calls, delta) {
  const { index, function: part = {}, ...fields } = delta;
  const position = callIndex(calls, { index, id: fields.id });
  const call = (calls[position] ??= { type: 'function', function: { name: '', arguments: '' } });
  // Later pieces may repeat a field as empty.
  Object.assign(call, Object.fromEntries(Object.entries(fields).filter(([, value]) => value)));
  if (part.name) call.function.name = part.name;
  call.function.arguments += part.arguments ?? '';
}

function addChoice(state, choice) {
  const { delta = {}, finish_reason: finished } = choice;
  state.seen = true;
  state.content += delta.content ?? '';
  for (const call of delta.tool_calls ?? []) addCall(state.calls, call);
  if (finished) state.done = true;
}

function joinChoices(parsed, done) {
  const state = { content: '', calls: [], seen: false, done };
  for (const { choices } of parsed) if (choices?.[0]) addChoice(state, choices[0]);
  if (!state.done) throw new Error(unfinished);
  if (!state.seen) return { choices: [] };
  const calls = state.calls.filter(Boolean);
  const message = { role: 'assistant', content: state.content || null };
  return { choices: [{ message: calls.length ? { ...message, tool_calls: calls } : message }] };
}

const textFields = new Set(['text', 'thought', 'thoughtSignature']);
const isText = (part) => typeof part.text === 'string' && Object.keys(part).every((key) => textFields.has(key));

// A non-streaming reply holds one text part, with the signature that the stream sends at its end.
function addPart(parts, part) {
  const last = parts.at(-1);
  const joins = last && isText(last) && isText(part) && !last.thoughtSignature && !last.thought === !part.thought;
  if (joins) parts[parts.length - 1] = { ...last, ...part, text: last.text + part.text };
  else parts.push(part);
}

function addCandidate(state, { candidates, promptFeedback }) {
  const candidate = candidates?.[0] ?? {};
  const content = candidate.content ?? {};
  state.role ??= content.role;
  for (const part of content.parts ?? []) addPart(state.parts, part);
  state.done ||= Boolean(candidate.finishReason || promptFeedback?.blockReason);
}

function joinCandidates(parsed) {
  const state = { parts: [], role: undefined, done: false };
  for (const reply of parsed) addCandidate(state, reply);
  const { parts, role, done } = state;
  if (!done) throw new Error(unfinished);
  return { candidates: parts.length ? [{ content: { role: role ?? 'model', parts } }] : [] };
}

/** @param {string} text */
export function joinEventStream(text) {
  const { parsed, done } = events(text);
  if (parsed.some(({ type }) => type?.startsWith('message_'))) return joinMessage(parsed);
  if (parsed.some(({ candidates, promptFeedback }) => candidates || promptFeedback)) return joinCandidates(parsed);
  return joinChoices(parsed, done);
}
