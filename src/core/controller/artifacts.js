import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { maxImageBytes } from '../../protocol/tools.js';
import { textPage } from '../bounded-text.js';
import { artifactDetails, artifactFile, artifactText, formatResults, requireUsableArtifact } from '../file-export.js';

export function manageArtifact(context, owner, { input }) {
  const { artifacts } = context;
  if (input.action === 'list') return { artifacts: artifacts.list(owner) };
  const entry = artifacts.get(owner, input.fileId);
  if (!entry) {
    throw new BrowserToolError(
      `Artifact ${input.fileId} is not available in this session.`,
      toolFailures.artifactNotFound,
    );
  }
  return readArtifact(requireUsableArtifact(entry, input.fileId), input);
}

function readArtifact(entry, { format = 'text', offset, maxChars }) {
  const details = { ...artifactDetails(entry), format, untrustedPageContent: true };
  if (format === 'text' && entry.source === 'generated' && entry.mimeType.startsWith('image/')) {
    return { ...details, ...readImage(entry, { offset, maxChars }) };
  }
  return { ...details, ...textPage(formatResults(artifactText(entry), format), { offset, maxChars }) };
}

function readImage(entry, { offset, maxChars }) {
  const { mimeType, data } = artifactFile(entry);
  if (data.length <= maxImageBytes) return { image: { mimeType, data } };
  const { text: imageData, ...page } = textPage(data, { offset, maxChars });
  return { encoding: 'base64', ...page, imageData };
}
