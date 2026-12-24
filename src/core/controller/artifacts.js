import { fitEncoded } from '../bounded-text.js';
import { artifactDetails, artifactText, formatResults, requireUsableArtifact } from '../file-export.js';

const defaultReadChars = 32_000;
// The companion repeats the reply as text and structured content in one 256 KiB MCP message.
const maxReadBytes = 64 * 1024;

export function manageArtifact(context, owner, { input }) {
  const { artifacts } = context;
  if (input.action === 'list') return { artifacts: artifacts.list(owner) };
  const entry = requireUsableArtifact(artifacts.get(owner, input.fileId), input.fileId);
  return readArtifact(entry, input);
}

function readArtifact(entry, { format = 'text', offset = 0, maxChars = defaultReadChars }) {
  const text = formatResults(artifactText(entry), format);
  // A code unit is at least one encoded byte, so a longer slice could never fit the reply bound.
  const slice = text.slice(offset, offset + Math.min(maxChars, maxReadBytes));
  // JSON escaping can expand control characters and quotes, so bound the encoded slice, not its length.
  const fitted = fitEncoded(slice, maxReadBytes);
  const nextOffset = offset + fitted.text.length < text.length ? offset + fitted.text.length : undefined;
  return {
    ...artifactDetails(entry),
    format,
    offset,
    text: fitted.text,
    ...(nextOffset !== undefined && { nextOffset }),
    untrustedPageContent: true,
  };
}
