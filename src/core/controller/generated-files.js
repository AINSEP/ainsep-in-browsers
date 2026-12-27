import { toolFailures } from '../../protocol/errors.js';
import { maxLogReplyBytes } from '../activity-log.js';
import { encodedSize, fitEncoded } from '../bounded-text.js';
import { artifactBytes, DownloadInterruptedError, generatedFileReceipt } from '../file-export.js';

const encoder = new TextEncoder();

/** Records a browser download as a session artifact from its start through completion or failure. */
export function artifactSink({ artifacts }, owner, { tabId = undefined, source = 'download', screenshot = undefined }) {
  return {
    started: ({ filename, mimeType, downloadId }) =>
      artifacts.add(owner, {
        name: filename,
        mimeType,
        source,
        state: 'pending',
        downloadId,
        tabId,
        ...(screenshot && { screenshot }),
      }).id,
    completed(id, { chunks, bytes, mimeType, ...receipt }) {
      artifacts.update(id, { chunks, bytes, mimeType, state: 'complete', ...receiptFields(receipt) });
    },
    failed(id, error) {
      artifacts.update(id, { state: artifactFailureState(error) });
    },
  };
}

/** @param {{path?: string, filename?: string, downloadId?: number}} receipt */
function receiptFields({ path, filename, downloadId }) {
  return {
    ...(path && { path }),
    ...(filename && { name: filename, filename }),
    ...(downloadId !== undefined && { downloadId }),
  };
}

function artifactFailureState(error) {
  if (error?.name === 'AbortError' || error?.failure === toolFailures.timeout) return 'unknown';
  // Browsers report a user's cancellation and a failed write as the same interruption.
  if (error instanceof DownloadInterruptedError) return 'interrupted';
  return 'failed';
}

/** Store the complete, already-masked file in the session, independently of a browser download. */
export function storeGenerated(
  { artifacts },
  owner,
  { filename, mimeType, chunks, tabId = undefined, screenshot = undefined },
) {
  const bytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const entry = artifacts.add(owner, {
    name: filename,
    mimeType,
    source: 'generated',
    chunks,
    bytes,
    ...(tabId !== undefined && { tabId }),
    ...(screenshot && { screenshot }),
  });
  return generatedFileReceipt({ fileId: entry.id, filename, mimeType, bytes, downloadId: null, complete: true });
}

/**
 * Present an already-masked result. Use a filename stem and supply the inline reply's encoded byte budget.
 * @param {object} context
 * @param {string} owner
 * @param {{result: any, filename: string, maxBytes: number, content?: { text?: string, chunks: Uint8Array[], extension: string, mimeType: string }, summary?: {tabId?: number, [field: string]: unknown}}} options
 */
export function presentGenerated(context, owner, { result, filename, maxBytes, summary = {}, content }) {
  const image = typeof result === 'object' && result?.image;
  if (!image && encodedSize(result) <= maxBytes) return result;

  return storePresented(context, owner, {
    result,
    filename,
    maxBytes,
    summary,
    content: content ?? generatedContent(result, image),
    image,
  });
}

// Room beside a full page of log entries for the reply's counts and cursor.
const logSummaryBytes = 16 * 1024;

// A single entry longer than a log page is stored whole, to be read in pages with browser_artifact.
export function presentLog(context, owner, { result, filename }) {
  const summary = { ...result };
  delete summary.entries;
  return presentGenerated(context, owner, { result, filename, maxBytes: maxLogReplyBytes + logSummaryBytes, summary });
}

function generatedContent(result, image) {
  return image ? generatedImage(image) : generatedText(result);
}

function storePresented(context, owner, { result, filename, maxBytes, summary, content, image }) {
  const file = storeGenerated(context, owner, {
    ...content,
    filename: filename + content.extension,
    tabId: summary.tabId,
  });
  const base = { omitted: true, file, ...(result?.untrustedPageContent && { untrustedPageContent: true }) };
  const details = { ...summary, ...base };
  const bounded = encodedSize(details) <= maxBytes ? details : base;
  return image ? bounded : withPreview(bounded, content.text, maxBytes);
}

function generatedText(result) {
  const plain = typeof result === 'string';
  const text = plain ? result : JSON.stringify(result);
  return {
    text,
    chunks: [encoder.encode(text)],
    extension: plain ? '.txt' : '.json',
    mimeType: plain ? 'text/plain' : 'application/json',
  };
}

export function imageFileExtension(mimeType) {
  // Keep the extension aligned with the encoder's actual subtype. JPEG uses the usual .jpg suffix.
  const subtype = mimeType.split('/')[1];
  return subtype === 'jpeg' ? 'jpg' : subtype;
}

function generatedImage({ mimeType, data }) {
  return { mimeType, extension: '.' + imageFileExtension(mimeType), chunks: [artifactBytes({ data })] };
}

function withPreview(details, text, maxBytes) {
  const available = maxBytes - encodedSize({ ...details, preview: '' }) + encodedSize('');
  const { text: preview } = fitEncoded(text, available);
  return preview ? { ...details, preview } : details;
}
