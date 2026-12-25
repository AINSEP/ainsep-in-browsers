import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { textPage } from '../bounded-text.js';
import { artifactDetails, artifactText, formatResults, requireUsableArtifact } from '../file-export.js';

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
  const page = textPage(formatResults(artifactText(entry), format), { offset, maxChars });
  return { ...artifactDetails(entry), format, ...page, untrustedPageContent: true };
}
