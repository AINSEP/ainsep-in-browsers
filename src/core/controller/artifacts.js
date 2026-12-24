import { textPage } from '../bounded-text.js';
import { artifactDetails, artifactText, formatResults, requireUsableArtifact } from '../file-export.js';

export function manageArtifact(context, owner, { input }) {
  const { artifacts } = context;
  if (input.action === 'list') return { artifacts: artifacts.list(owner) };
  const entry = requireUsableArtifact(artifacts.get(owner, input.fileId), input.fileId);
  return readArtifact(entry, input);
}

function readArtifact(entry, { format = 'text', offset, maxChars }) {
  const page = textPage(formatResults(artifactText(entry), format), { offset, maxChars });
  return { ...artifactDetails(entry), format, ...page, untrustedPageContent: true };
}
