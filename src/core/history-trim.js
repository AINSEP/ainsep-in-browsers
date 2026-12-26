import { encodedSize as size, fitEncoded } from './bounded-text.js';

// Session storage gives the whole extension 10 MB. History and the cursor each get up to 1 MB per window and
// 4 MB across windows. The visible transcript gets 250 kB per window and 1 MB across windows, leaving room
// for run metadata. Measure serialized UTF-8 bytes so multilingual chats share the same budgets.
const chatBytes = 1_000_000;
const allChatBytes = 4_000_000;
const transcriptBytes = 250_000;
const allTranscriptBytes = 1_000_000;
// Screenshots are most of the size, and only the latest ones still describe the page.
const keptImages = 2;
const removed = '[Removed to save space]';

export const historyBudget = (chats) => Math.min(chatBytes, Math.floor(allChatBytes / chats));
export const transcriptBudget = (chats) => Math.min(transcriptBytes, Math.floor(allTranscriptBytes / chats));

// The image blocks of the OpenAI-compatible, Anthropic and Gemini message shapes.
const isImage = (part) => part.type === 'image' || part.type === 'image_url' || Boolean(part.inlineData);
const placeholder = (part) => (part.inlineData ? { text: removed } : { type: 'text', text: removed });

function imageLimit(budget) {
  let spare = keptImages;
  return (part) => {
    const bytes = Math.max(0, size(part) - size(placeholder(part)));
    if (!spare || bytes > budget) return placeholder(part);
    spare--;
    budget -= bytes;
    return part;
  };
}

// Parts are visited newest first, so the limit keeps the latest screenshots.
function limitParts(parts, limit) {
  const limited = parts.toReversed().map((part) => {
    if (isImage(part)) return limit(part);
    return Array.isArray(part.content) ? { ...part, content: limitParts(part.content, limit) } : part;
  });
  return limited.reverse();
}

function mapImages(messages, limit) {
  const limited = messages.toReversed().map((message) => {
    if (message.parts) return { ...message, parts: limitParts(message.parts, limit) };
    if (!Array.isArray(message.content)) return message;
    return { ...message, content: limitParts(message.content, limit) };
  });
  return limited.reverse();
}

// A typed prompt starts a turn. Tool results and screenshots also use the user role, with other contents.
function isPrompt({ role, content, parts }) {
  if (role !== 'user') return false;
  return typeof content === 'string' || (parts?.length === 1 && typeof parts[0].text === 'string');
}

// Whole turns go, so every tool call keeps its result. The latest turn always stays.
function dropTurns(messages, budget, { startsTurn, measure = (index) => size(messages[index]) }) {
  let turnStart;
  // Array brackets and separators count toward the persisted JSON too.
  let bytes = 1;
  for (let index = messages.length - 1; index >= 0; index--) {
    bytes += measure(index) + 1;
    if (bytes > budget && turnStart !== undefined) return messages.slice(turnStart);
    if (startsTurn(messages[index])) turnStart = index;
  }
  return messages;
}

function keepSmaller(original, compacted) {
  return size(compacted) < size(original) ? compacted : original;
}

function clearPart(part) {
  if (part.type === 'tool_result') return keepSmaller(part, { ...part, content: removed });
  if (!part.functionResponse) return part;
  return keepSmaller(part, { ...part, functionResponse: { ...part.functionResponse, response: { note: removed } } });
}

function clearResults(message) {
  if (message.role === 'tool') return { ...message, content: removed };
  if (message.parts) return { ...message, parts: message.parts.map(clearPart) };
  if (!Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map(clearPart) };
}

function compactWithin(entries, budget, shorten) {
  let total = size(entries);
  return entries.map((entry, index) => {
    if (total <= budget) return entry;
    const compacted = shorten(entry, index);
    const saved = size(entry) - size(compacted);
    if (saved <= 0) return entry;
    total -= saved;
    return compacted;
  });
}

// Anthropic rejects thinking blocks after edited history. Keep a text block if an assistant only thought.
function withoutThinking(messages) {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const content = message.content.filter(({ type }) => type !== 'thinking' && type !== 'redacted_thinking');
    if (content.length === message.content.length) return message;
    return { ...message, content: content.length ? content : [{ type: 'text', text: removed }] };
  });
}

// Choose whole turns by their text, then give the newest screenshots room beside the retained turns.
function fitTurnsAndImages(messages, budget) {
  const stripped = mapImages(messages, placeholder);
  const turns = dropTurns(messages, budget, {
    startsTurn: isPrompt,
    measure: (index) => size(stripped[index]),
  });
  const retained = stripped.slice(messages.length - turns.length);
  return {
    messages: mapImages(turns, imageLimit(Math.max(0, budget - size(retained)))),
    // A replaced Gemini image can look like a typed message. Find the prompt before replacing images.
    promptIndex: turns.findLastIndex(isPrompt),
  };
}

function clearTextParts(parts) {
  return parts.map((part) => (typeof part.text === 'string' ? { ...part, text: removed } : part));
}

function clearText(message) {
  if (typeof message.content === 'string') return { ...message, content: removed };
  if (message.parts) return { ...message, parts: clearTextParts(message.parts) };
  if (Array.isArray(message.content)) return { ...message, content: clearTextParts(message.content) };
  return message;
}

function truncatePrompt(prompt, budget) {
  const plain = typeof prompt.content === 'string';
  const text = plain ? prompt.content : prompt.parts[0].text;
  const { text: prefix } = fitEncoded(text, budget - size(prompt) + size(text));
  if (plain) return { ...prompt, content: prefix };
  return { ...prompt, parts: [{ ...prompt.parts[0], text: prefix }] };
}

// An exceptionally long turn keeps its latest prompt and paired tools. Only an oversized prompt itself can be cut.
function compactOldText(messages, { budget, promptIndex }) {
  const compacted = compactWithin(messages, budget, (message, index) =>
    index === promptIndex ? message : clearText(message),
  );
  const prompt = compacted[promptIndex];
  if (prompt && size([prompt]) > budget) {
    compacted[promptIndex] = truncatePrompt(prompt, budget - size(compacted) + size(prompt));
  }
  return compacted;
}

export function trimMessages(messages, budget) {
  if (size(messages) <= budget) return messages;
  const history = withoutThinking(messages);
  if (size(history) <= budget) return history;
  const { messages: turns, promptIndex } = fitTurnsAndImages(history, budget);
  // A long turn can exceed the budget alone. Compact its oldest tool results before trimming ordinary text.
  return compactOldText(compactWithin(turns, budget, clearResults), { budget, promptIndex });
}

function compactEntry(entry, budget) {
  if (size(entry) <= budget) return entry;
  // A JSON escape can take six bytes per code unit. Leave room for the omission marker and the line break.
  const allowance = Math.max(0, Math.floor((budget - size({ ...entry, text: removed }) - 2) / 6));
  return {
    ...entry,
    text: `${entry.text.slice(0, allowance)}
${removed}`,
  };
}

function transcriptTail(messages, budget) {
  const last = messages.length - 1;
  const first = messages[0];
  // An unusually long turn still gets its prompt and newest reply. Unsolicited replies have no prompt.
  const prompt = last > 0 && first.role === 'user' ? compactEntry(first, Math.floor(budget / 2)) : undefined;
  let remaining = budget - (prompt ? size(prompt) + 1 : 0) - 2;
  const newest = compactEntry(messages[last], remaining);
  const tail = [newest];
  remaining -= size(newest) + 1;
  let start = last;
  while (start > Number(Boolean(prompt))) {
    const entry = messages[start - 1];
    remaining -= size(entry) + 1;
    if (remaining < 0) break;
    tail.push(entry);
    start--;
  }
  if (prompt) tail.push(prompt);
  return { messages: tail.reverse(), start, prompt: Boolean(prompt) };
}

// The transcript is a display copy. Agent inboxes keep their own pending messages until the agent picks them up.
export function trimTranscript(messages, budget, firstReply = messages.length) {
  const recent = dropTurns(messages, budget, { startsTurn: ({ role }) => role === 'user' });
  const offset = messages.length - recent.length;
  if (!recent.length || size(recent) <= budget) {
    return { messages: recent, firstReply: Math.max(0, firstReply - offset) };
  }
  const tail = transcriptTail(recent, budget);
  const keptPrompt = tail.prompt && firstReply > offset;
  return {
    messages: tail.messages,
    firstReply: Math.max(0, firstReply - offset - tail.start) + Number(keptPrompt),
  };
}

// Results of the current step wait here, screenshots included, until the step's last tool finishes.
function trimResults(results, budget) {
  const recent = results.filter(({ output }) => output?.image).slice(-keptImages);
  const limited = results.map((result) => {
    if (!result.output?.image || recent.includes(result)) return result;
    return { ...result, output: { ...result.output, image: undefined } };
  });
  return compactWithin(limited, budget, (result) =>
    result.output ? { ...result, output: { note: removed } } : result,
  );
}

export function trimCursor(cursor, budget) {
  const { messages, results, step, ...state } = cursor;
  const checkpoint = {
    ...state,
    // The assistant entry is already in messages. Only the calls are needed to resume the step.
    ...(step && { step: { calls: step.calls } }),
    messages: [],
    ...(results && { results: [] }),
  };
  // Count state and field names once, and give each array its brackets when applying its own budget.
  const available = budget - size(checkpoint) + size([]);
  const trimmed = trimMessages(messages, Math.max(0, available));
  const resultBudget = Math.max(0, available - size(trimmed) + size([]));
  return {
    ...checkpoint,
    messages: trimmed,
    ...(results && { results: trimResults(results, resultBudget) }),
  };
}
