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

const encoder = new TextEncoder();
const size = (value) => encoder.encode(JSON.stringify(value)).length;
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

function limitImages(messages, budget) {
  const limit = imageLimit(budget);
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
function dropTurns(messages, budget, startsTurn) {
  let turnStart;
  // Array brackets and separators count toward the persisted JSON too.
  let bytes = 1;
  for (let index = messages.length - 1; index >= 0; index--) {
    bytes += size(messages[index]) + 1;
    if (bytes > budget && turnStart !== undefined) return messages.slice(turnStart);
    if (startsTurn(messages[index])) turnStart = index;
  }
  return messages;
}

function clearPart(part) {
  if (part.type === 'tool_result') return { ...part, content: removed };
  if (!part.functionResponse) return part;
  return { ...part, functionResponse: { ...part.functionResponse, response: { note: removed } } };
}

function clearResults(message) {
  if (message.role === 'tool') return { ...message, content: removed };
  if (message.parts) return { ...message, parts: message.parts.map(clearPart) };
  if (!Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map(clearPart) };
}

// One long turn can exceed the budget alone, so its oldest tool results go next.
function clearOldResults(messages, budget) {
  let total = size(messages);
  return messages.map((message) => {
    if (total <= budget) return message;
    const cleared = clearResults(message);
    total -= size(message) - size(cleared);
    return cleared;
  });
}

// Anthropic rejects thinking blocks that follow an edited message. Leaving all of them out is allowed.
function withoutThinking(messages) {
  return messages.flatMap((message) => {
    if (!Array.isArray(message.content)) return [message];
    const content = message.content.filter(({ type }) => type !== 'thinking' && type !== 'redacted_thinking');
    return content.length ? [{ ...message, content }] : [];
  });
}

function fitImages(messages, budget) {
  const limited = limitImages(messages, budget);
  if (size(limited) <= budget) return limited;
  // Reserve room for turn text before allowing the newest screenshots back in.
  const stripped = limitImages(limited, 0);
  return limitImages(limited, Math.max(0, budget - size(stripped)));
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

// An exceptionally long last turn still keeps its tool calls and results, even when text needs compacting.
function compactOldText(messages, budget) {
  let bytes = size(messages);
  return messages.map((message) => {
    if (bytes <= budget) return message;
    const cleared = clearText(message);
    const saved = size(message) - size(cleared);
    if (saved <= 0) return message;
    bytes -= saved;
    return cleared;
  });
}

export function trimMessages(messages, budget) {
  const turns = dropTurns(fitImages(messages, budget), budget, isPrompt);
  const trimmed = compactOldText(clearOldResults(turns, budget), budget);
  return JSON.stringify(trimmed) === JSON.stringify(messages) ? messages : withoutThinking(trimmed);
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
  const recent = dropTurns(messages, budget, ({ role }) => role === 'user');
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
  let bytes = size(limited);
  return limited.map((result) => {
    if (bytes <= budget || !result.output) return result;
    const compacted = { ...result, output: { note: removed } };
    bytes -= size(result) - size(compacted);
    return compacted;
  });
}

export function trimCursor(cursor, budget) {
  const { messages, results, step, ...state } = cursor;
  const trimmed = trimMessages(messages, budget);
  return {
    ...state,
    messages: trimmed,
    // The assistant entry is already in messages. Only the calls are needed to resume the step.
    ...(step && { step: { calls: step.calls } }),
    ...(results && { results: trimResults(results, budget - size(trimmed)) }),
  };
}
