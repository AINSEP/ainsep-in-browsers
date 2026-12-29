import { constants } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import path from 'node:path';

// A multiple of 3 encodes to base64 without padding, so the pieces join into one valid string.
// Its 192 KiB encoding leaves room for the envelope under the 1 MiB message limit.
export const chunkBytes = 144 * 1024;

// The page's accept filter compares MIME types, so common upload formats get theirs from the extension.
const mimeTypes = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rtf': 'application/rtf',
  '.svg': 'image/svg+xml',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.txt': 'text/plain',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
};

const reasons = {
  ENOENT: 'No file exists at',
  EACCES: 'The companion is not allowed to read',
  EPERM: 'The companion is not allowed to read',
  ENOTFILE: 'Choose a file, not a folder or device, at',
  RELATIVE: 'Use an absolute path instead of',
};

class UploadError extends Error {
  name = 'UploadError';
}

export function mimeType(file) {
  const extension = path.extname(file).toLowerCase();
  return Object.hasOwn(mimeTypes, extension) ? mimeTypes[extension] : 'application/octet-stream';
}

function readError(file, error) {
  const reason = Object.hasOwn(reasons, error.code) ? reasons[error.code] : 'The companion could not read';
  return new UploadError(`${reason} ${file}.`);
}

async function openRegularFile(file, open) {
  let handle;
  try {
    if (!path.isAbsolute(file)) throw Object.assign(new Error('Relative path'), { code: 'RELATIVE' });
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw Object.assign(new Error('Not a file'), { code: 'ENOTFILE' });
    return handle;
  } catch (error) {
    await handle?.close().catch(() => {});
    throw readError(file, error);
  }
}

async function fill(handle, buffer, isLive) {
  let filled = 0;
  while (filled < buffer.length && isLive()) {
    const { bytesRead } = await handle.read({ buffer, offset: filled, length: buffer.length - filled, position: null });
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return filled;
}

async function sendFile(file, handle, { index, send, isLive }) {
  await send({ type: 'upload-file', index, name: path.basename(file), mimeType: mimeType(file) });
  for (;;) {
    const buffer = Buffer.alloc(chunkBytes);
    const filled = await fill(handle, buffer, isLive).catch((error) => {
      throw readError(file, error);
    });
    if (!isLive()) return false;
    if (filled) await send({ type: 'upload-chunk', index, data: buffer.toString('base64', 0, filled) });
    if (filled < chunkBytes) return true;
  }
}

/**
 * Opens every path before sending any bytes, so a missing file fails the call without a partial upload.
 * Resolves false when the call ended while the files were being sent.
 */
export async function sendFiles(paths, { send, isLive, open = openFile }) {
  const handles = [];
  try {
    for (const file of paths) {
      if (!isLive()) return false;
      handles.push(await openRegularFile(file, open));
    }
    for (const [index, handle] of handles.entries()) {
      if (!isLive() || !(await sendFile(paths[index], handle, { index, send, isLive }))) return false;
    }
    return true;
  } catch (error) {
    throw error instanceof UploadError
      ? error
      : new UploadError('The companion could not send the files to the browser.');
  } finally {
    await Promise.all(handles.map((handle) => handle.close().catch(() => {})));
  }
}
