import { maxAttachmentBytes } from '../../protocol/limits.js';
import { artifactFile, requireUsableArtifact } from '../file-export.js';
import { withAgentGlowHidden } from './agent-glow.js';
import { documentScope } from './scopes.js';

/**
 * Resolves the files for one upload from its single source: sidebar attachments or session artifacts, local
 * files the companion sent ahead of the call, or a screenshot of the tab. Each file carries its name, MIME
 * type and base64 data.
 */
export async function uploadFiles(context, owner, { state, toolCall }) {
  const { input, upload } = toolCall;
  if (input.fileIds) return attachedFiles({ state, artifacts: context.artifacts, owner }, input.fileIds);
  if (input.paths) return companionFiles(upload, input.paths);
  const file = await screenshotFile(context, owner, toolCall);
  return { files: [file], preview: `data:${file.mimeType};base64,${file.data}` };
}

function attachedFiles({ state, artifacts, owner }, fileIds) {
  const sources = { state, artifacts, owner };
  const entries = fileIds.map((id) => currentFile(sources, id));
  if (entries.some((entry) => !entry)) throw new Error('Select files again in the side panel.');
  entries.forEach((entry, index) => requireUsableArtifact(entry, fileIds[index]));
  return {
    files: entries.map(artifactFile),
    verifyFiles: () => fileIds.every((id, index) => currentFile(sources, id) === entries[index]),
  };
}

function currentFile({ state, artifacts, owner }, id) {
  return state.files.get(id) ?? artifacts.get(owner, id);
}

function companionFiles(upload, paths) {
  if (upload?.length !== paths.length) throw new Error('The companion did not deliver the files. Try again.');
  return { files: upload };
}

async function screenshotFile(context, owner, { input: { tabId }, signal }) {
  const { capture, now } = context;
  if (!capture?.screenshot)
    throw new Error('Screenshot uploads need tab capture, which this browser does not offer yet.');
  const { origin, documentId, check } = await documentScope(context, owner, tabId);
  // The image goes to the page rather than to the MCP client, so it may use the whole attachment budget.
  const image = await withAgentGlowHidden(context, tabId, () =>
    capture.screenshot({ tabId, origin, documentId, signal, imageBytes: maxAttachmentBytes }),
  );
  await check();
  const extension = image.mimeType === 'image/png' ? 'png' : 'jpg';
  return { name: `screenshot-${now()}.${extension}`, mimeType: image.mimeType, data: image.data };
}
