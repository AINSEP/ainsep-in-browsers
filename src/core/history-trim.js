// Trims the saved copy of a conversation so that it fits in session storage. The live conversation is not changed.

// storage.session holds 10 MB for the whole extension. A running chat is saved twice, as history and as the run
// cursor, and every window shares the total.
const chatCharacters = 1_000_000;
const allChatCharacters = 4_000_000;
// Screenshots are most of the size, and only the latest ones still describe the page.
const keptImages = 2;
const removed = '[Removed to save space]';

export const historyBudget = (chats) => Math.min(chatCharacters, Math.floor(allChatCharacters / chats));

const size = (value) => JSON.stringify(value).length;
// The image blocks of the OpenAI-compatible, Anthropic and Gemini message shapes.
const isImage = (part) => part.type === 'image' || part.type === 'image_url' || Boolean(part.inlineData);
const placeholder = (part) => (part.inlineData ? { text: removed } : { type: 'text', text: removed });

function imageLimit() {
  let spare = keptImages;
  return (part) => (spare-- > 0 ? part : placeholder(part));
}

// Parts are visited newest first, so the limit keeps the latest screenshots.
function limitParts(parts, limit) {
  const limited = parts.toReversed().map((part) => {
    if (isImage(part)) return limit(part);
    return Array.isArray(part.content) ? { ...part, content: limitParts(part.content, limit) } : part;
  });
  return limited.reverse();
}

function limitImages(messages) {
  const limit = imageLimit();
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
function dropTurns(messages, budget) {
  let kept = messages;
  while (size(kept) > budget) {
    const next = kept.findIndex((message, index) => index > 0 && isPrompt(message));
    if (next < 0) break;
    kept = kept.slice(next);
  }
  return kept;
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

export function trimMessages(messages, budget) {
  const trimmed = clearOldResults(dropTurns(limitImages(messages), budget), budget);
  return JSON.stringify(trimmed) === JSON.stringify(messages) ? messages : withoutThinking(trimmed);
}

// Results of the current step wait here, screenshots included, until the step's last tool finishes.
function trimResults(results) {
  const latest = results.filter(({ output }) => output?.image).slice(-keptImages);
  return results.map((result) => {
    if (!result.output?.image || latest.includes(result)) return result;
    return { ...result, output: { ...result.output, image: undefined } };
  });
}

export function trimCursor(cursor, budget) {
  const { messages, results } = cursor;
  return { ...cursor, messages: trimMessages(messages, budget), ...(results && { results: trimResults(results) }) };
}
