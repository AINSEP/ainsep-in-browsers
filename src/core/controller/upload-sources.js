import { maxAttachmentBytes } from '../../protocol/limits.js';
import { artifactFile, requireUsableArtifact } from '../file-export.js';
import { withPageOverlaysHidden } from './agent-glow.js';
import { documentLifetime, pointerDialogOpening } from './native-tools.js';
import { documentScope, frameScope, mapPoint } from './scopes.js';
import { record } from './sessions.js';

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
  const files = entries.map(artifactFile);
  checkUploadSize(files);
  return {
    files,
    verifyFiles: () => fileIds.every((id, index) => currentFile(sources, id) === entries[index]),
  };
}

// The files travel together in one call, so their combined bytes share the attachment budget.
function checkUploadSize(files) {
  const bytes = files.reduce((total, { data }) => total + base64Bytes(data), 0);
  if (bytes > maxAttachmentBytes) throw new Error('Attachments must total at most 6 MiB.');
}

function base64Bytes(data) {
  // Each quartet encodes three bytes, minus one byte for each padding character.
  return (data.length / 4) * 3 - Number(data.endsWith('=')) - Number(data.endsWith('=='));
}

function currentFile({ state, artifacts, owner }, id) {
  return state.files.get(id) ?? artifacts.get(owner, id);
}

/**
 * Clicks the approved visible control and lets Chrome name the file chooser's input. The page operation then
 * validates that input with the same attachment rules as a direct upload and fires its input and change events.
 */
export async function chooserUpload(context, owner, { tabId, ref, entry, target, files, signal }) {
  const { browser, nativeInput, dialogs } = context;
  const scope = await documentScope(context, owner, tabId);
  const frame =
    entry.documentId !== scope.documentId
      ? await frameScope(context, owner, { tabId, target: entry, preparedScope: scope })
      : undefined;
  const result = await nativeInput.upload({
    tabId,
    origin: entry.site,
    childFrame: Boolean(frame),
    signal: documentLifetime(scope, signal),
    check: frame ? () => frame.check(true) : scope.check,
    start: (reveal) => chooserPoint(context, { tabId, ref, entry, target, frame, reveal }),
    setFiles: ({ token, detached = false }) =>
      browser.runInPage(tabId, entry.documentId, {
        origin: entry.origin,
        action: 'upload',
        kind: 'upload-chooser',
        chooserToken: token,
        detached,
        files,
      }),
    dialogOpening: pointerDialogOpening(dialogs, tabId),
  });
  if (!result.requiresDialog) record(context, `Attached files through a page control on ${entry.site}.`);
  return { tabId, action: 'upload', ...result };
}

async function chooserPoint(context, { tabId, ref, entry, target, frame, reveal }) {
  const { browser } = context;
  const local = await browser.runInPage(tabId, entry.documentId, {
    origin: entry.origin,
    action: 'upload',
    ref,
    kind: 'pointer-point',
    signature: target.signature,
    reveal,
    frameLocal: Boolean(frame),
    forAct: true,
  });
  return frame ? mapPoint(context, frame, local) : local;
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
  const image = await withPageOverlaysHidden(context, tabId, () =>
    capture.screenshot({ tabId, origin, documentId, signal, imageBytes: maxAttachmentBytes }),
  );
  await check();
  const extension = image.mimeType === 'image/png' ? 'png' : 'jpg';
  return { name: `screenshot-${now()}.${extension}`, mimeType: image.mimeType, data: image.data };
}
