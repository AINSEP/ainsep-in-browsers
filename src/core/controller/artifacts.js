import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { maxImageBytes } from '../../protocol/tools.js';
import { textPage } from '../bounded-text.js';
import {
  artifactBytes,
  artifactDetails,
  artifactFile,
  artifactText,
  formatResults,
  requireUsableArtifact,
} from '../file-export.js';

import { artifactSink, storeGenerated } from './generated-files.js';

export function manageArtifact(context, owner, { input, signal }) {
  const { artifacts } = context;
  if (input.action === 'list') return { artifacts: artifacts.list(owner) };
  if (input.action === 'compare') return compareArtifacts(context, owner, { input, signal });
  return readArtifact(ownedArtifact(artifacts, owner, input.fileId), input);
}

function ownedArtifact(artifacts, owner, id) {
  const entry = artifacts.get(owner, id);
  if (!entry) {
    throw new BrowserToolError(`Artifact ${id} is not available in this session.`, toolFailures.artifactNotFound);
  }
  return requireUsableArtifact(entry, id);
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

function comparableScreenshot(entry) {
  if (!entry.screenshot || !entry.mimeType.startsWith('image/')) {
    throw new Error('Compare two masked screenshots retained as artifacts or files.');
  }
  return { bytes: artifactBytes(entry), mimeType: entry.mimeType, masks: entry.screenshot.masks };
}

async function saveDiff(context, owner, { bytes, saveAs, signal }) {
  const mimeType = 'image/png';
  const chunks = [bytes];
  if (!saveAs)
    return storeGenerated(context, owner, {
      filename: `screenshot-diff-${context.now()}.png`,
      mimeType,
      chunks,
    });
  const check = () => {
    signal?.throwIfAborted();
    if (!context.clients.has(owner)) throw new Error('The artifact session ended before saving the difference.');
  };
  const artifact = artifactSink(context, owner, { source: 'generated' });
  const scope = { sessionOnly: true, check, signal, artifact };
  return context.files.saveGenerated(scope, { chunks, bytes: bytes.byteLength }, { filename: saveAs, mimeType });
}

async function compareArtifacts(context, owner, { input, signal }) {
  const { baselineId, actualId, threshold = 0, ignore = [], diffImage = true, saveAs } = input;
  const get = (id) => comparableScreenshot(ownedArtifact(context.artifacts, owner, id));
  const baseline = get(baselineId);
  const actual = get(actualId);
  const { diff, ...result } = await context.capture.compareFiles({
    baseline,
    actual,
    threshold,
    ignore,
    diffImage: diffImage || Boolean(saveAs),
  });
  signal?.throwIfAborted();
  const base = { action: 'compare', baselineId, actualId, ...result };
  if (!diff) return base;
  const file = await saveDiff(context, owner, { bytes: diff.bytes, saveAs, signal });
  const { mimeType, data } = diff.preview;
  return { ...base, diffFileId: file.fileId, ...(saveAs && { file }), ...(diffImage && { image: { mimeType, data } }) };
}
