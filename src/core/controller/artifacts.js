import { artifactDetails, artifactText, formatResults, requireUsableArtifact } from '../file-export.js';

const defaultReadChars = 32_000;
// Keep the reply inside the shared 256 KiB frame after JSON escaping expands the text.
const maxReadChars = 64_000;

export function manageArtifact(context, owner, { input }) {
  const { artifacts } = context;
  if (input.action === 'list') return { artifacts: artifacts.list(owner) };
  const entry = requireUsableArtifact(artifacts.get(owner, input.fileId), input.fileId);
  return readArtifact(entry, input);
}

function readArtifact(entry, { format = 'text', offset = 0, maxChars = defaultReadChars }) {
  const text = formatResults(artifactText(entry), format);
  const slice = text.slice(offset, offset + Math.min(maxChars, maxReadChars));
  const nextOffset = offset + slice.length < text.length ? offset + slice.length : undefined;
  return {
    ...artifactDetails(entry),
    format,
    offset,
    text: slice,
    ...(nextOffset !== undefined && { nextOffset }),
  };
}
