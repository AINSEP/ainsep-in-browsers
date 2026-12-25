import { toolFailures } from '../../protocol/errors.js';
import { DownloadInterruptedError } from '../file-export.js';

/** Records a browser download as a session artifact from its start through completion or failure. */
export function artifactSink({ artifacts }, owner, tabId) {
  return {
    started: ({ filename, mimeType, downloadId }) =>
      artifacts.add(owner, { name: filename, mimeType, source: 'download', state: 'pending', downloadId, tabId }).id,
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
