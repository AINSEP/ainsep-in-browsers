import { maxAttachmentBytes } from '../../protocol/limits.js';
import { withAgentGlowHidden } from './agent-glow.js';
import { documentScope } from './scopes.js';

/**
 * Resolves the files for one upload from its single source: sidebar attachments, local files the companion
 * sent ahead of the call, or a screenshot of the tab. Each file carries its name, MIME type and base64 data.
 */
export async function uploadFiles(context, owner, { state, toolCall }) {
  const { input, upload } = toolCall;
  if (input.fileIds) return attachedFiles(state, input.fileIds);
  if (input.paths) return companionFiles(upload, input.paths);
  const file = await screenshotFile(context, owner, toolCall);
  return { files: [file], preview: `data:${file.mimeType};base64,${file.data}` };
}

function attachedFiles(state, fileIds) {
  const files = fileIds.map((id) => state.files.get(id));
  if (files.some((file) => !file)) throw new Error('Select files again in the side panel.');
  return { files };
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
