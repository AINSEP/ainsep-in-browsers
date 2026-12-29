import { endianness } from 'node:os';
import { maxMessageBytes } from '../protocol/tools.js';

const littleEndian = endianness() === 'LE';
// A replacement character would silently change valid JSON around a corrupt byte.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function encodeMessage(message, native = false) {
  const bytes = Buffer.from(JSON.stringify(message));
  if (bytes.length > maxMessageBytes) throw new Error('Ainsep message exceeds the size limit.');
  if (!native) return Buffer.concat([bytes, Buffer.from('\n')]);
  const header = Buffer.alloc(4);
  if (littleEndian) header.writeUInt32LE(bytes.length);
  else header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

function readFrame(pending, native) {
  if (native && pending.length < 4) return;
  const offset = native ? 4 : 0;
  const length = native
    ? (littleEndian ? pending.readUInt32LE() : pending.readUInt32BE())
    : pending.indexOf(10);
  if (length > maxMessageBytes || length === 0) throw new Error('Invalid Ainsep message length.');
  if (length < 0 || pending.length < length + offset) return;
  const payload = pending.subarray(offset, offset + length);
  return { payload, rest: pending.subarray(length + (native ? offset : 1)) };
}

function deliver(payload, onMessage, onParseError) {
  let message;
  try {
    message = JSON.parse(utf8.decode(payload));
  } catch (error) {
    if (!onParseError) throw error;
    onParseError(error);
    return;
  }
  onMessage(message);
}

export function readMessages(stream, { native = false, onMessage, onError, onParseError = undefined }) {
  let pending = Buffer.alloc(0);
  const read = (chunk) => {
    try {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        const frame = readFrame(pending, native);
        if (!frame) break;
        pending = frame.rest;
        deliver(frame.payload, onMessage, onParseError);
      }
      if (pending.length > maxMessageBytes + 4) throw new Error('Ainsep message exceeds the size limit.');
    } catch (error) {
      stream.off('data', read);
      onError(error);
    }
  };
  stream.on('data', read);
  stream.on('error', onError);
}
