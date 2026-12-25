import { encodedSize } from '../bounded-text.js';
import { parseRedactedJSON, redactField } from '../network-details.js';
import { artifactSink, presentGenerated, storeGenerated } from './generated-files.js';

// This reply is repeated in the legacy text and structured MCP payloads.
const inlineBytes = 64 * 1024;
const mimeType = 'application/json';
const encoder = new TextEncoder();
// Match recognizable credential strings while preserving numeric identifiers in diagnostic exports.
const secretText = /\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/giu;

function redact(value) {
  return typeof value === 'string' ? value.replace(secretText, '[masked]') : value;
}

function serializedContent({ value, ...descriptor }) {
  const parsed = value !== undefined ? parseRedactedJSON(value) : undefined;
  const safe = descriptor.subtype === 'map' && Array.isArray(parsed) ? redactMapEntries(parsed) : parsed;
  const typed = descriptor.subtype && descriptor.subtype !== 'null';
  const content = value !== undefined && !typed ? safe : { ...descriptor, ...(value !== undefined && { value: safe }) };
  const text = JSON.stringify(content, (_key, entry) => redact(entry));
  return { text, mimeType, extension: '.json', chunks: [encoder.encode(text)] };
}

function redactMapEntries(entries) {
  return entries.map(([name, value]) => [name, typeof name === 'string' ? redactField(name, value) : value]);
}

export async function presentEvaluation(context, owner, { input, result, scope }) {
  const { output = 'inline', saveAs, tabId } = input;
  const receipt = { tabId, ...result, untrustedPageContent: true };
  const fits = encodedSize(receipt) <= inlineBytes;
  if (output === 'inline' && fits) return receipt;
  const filename = `evaluation-${context.now()}`;
  const content = serializedContent(result);
  const summary = { tabId, type: result.type, untrustedPageContent: true };
  if (output === 'inline') {
    return presentGenerated(context, owner, { result: receipt, filename, maxBytes: inlineBytes, summary, content });
  }
  const name = saveAs ?? filename + content.extension;
  const file = await retainEvaluation(context, owner, { scope, content, name, output });
  return { ...(fits ? receipt : summary), ...(!fits && { omitted: true }), file };
}

function retainEvaluation(context, owner, { scope, content, name, output }) {
  const { tabId } = scope;
  const { chunks, mimeType } = content;
  if (output === 'artifact') return storeGenerated(context, owner, { filename: name, mimeType, chunks, tabId });
  const artifact = artifactSink(context, owner, { tabId, source: 'generated' });
  const bytes = chunks[0].byteLength;
  return context.files.saveGenerated({ ...scope, artifact }, { chunks, bytes }, { filename: name, mimeType });
}
