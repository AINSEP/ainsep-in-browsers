import { endianness } from 'node:os';
import { maxMessageBytes } from '../protocol/tools.js';

const littleEndian = endianness() === 'LE';
// Native Messaging prefixes each JSON payload with an unsigned 32-bit byte count.
const nativeHeaderBytes = 4;
// Local sockets and MCP stdio use a single LF to separate JSON values.
const lineFeed = 10;
// A replacement character would silently change valid JSON around a corrupt byte.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function encodeMessage(message, native = false) {
  const bytes = Buffer.from(JSON.stringify(message));
  if (bytes.length > maxMessageBytes) throw new Error('Ainsep message exceeds the size limit.');
  if (!native) return Buffer.concat([bytes, Buffer.from('\n')]);
  const header = Buffer.alloc(nativeHeaderBytes);
  if (littleEndian) header.writeUInt32LE(bytes.length);
  else header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

function readFrame(pending, native, scanFrom) {
  if (native && pending.length < nativeHeaderBytes) return;
  const offset = native ? nativeHeaderBytes : 0;
  const length = native
    ? (littleEndian ? pending.readUInt32LE() : pending.readUInt32BE())
    : pending.indexOf(lineFeed, scanFrom);
  if (length > maxMessageBytes || length === 0) throw new Error('Invalid Ainsep message length.');
  if (length < 0 || pending.length < length + offset) return;
  const payload = pending.subarray(offset, offset + length);
  return { payload, bytes: length + (native ? offset : 1) };
}

function append(buffer, length, chunk) {
  const needed = length + chunk.length;
  if (buffer.length < needed) {
    // Geometric growth keeps total copying linear even if every read supplies only a few bytes.
    const grown = Buffer.alloc(Math.max(needed, buffer.length * 2));
    grown.set(buffer.subarray(0, length));
    buffer = grown;
  }
  buffer.set(chunk, length);
  return buffer;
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
  let length = 0;
  let consumed = 0;
  let scanFrom = 0;
  const read = (chunk) => {
    try {
      pending = append(pending, length, chunk);
      length += chunk.length;
      while (consumed < length) {
        const frame = readFrame(pending.subarray(consumed, length), native, scanFrom);
        if (!frame) {
          // A partial line has no newline in the bytes already scanned.
          scanFrom = length - consumed;
          break;
        }
        consumed += frame.bytes;
        scanFrom = 0;
        deliver(frame.payload, onMessage, onParseError);
      }
      if (consumed) pending = retainRemainder(pending, consumed, length);
      length -= consumed;
      consumed = 0;
      if (length > maxMessageBytes + nativeHeaderBytes) throw new Error('Ainsep message exceeds the size limit.');
    } catch (error) {
      stream.off('data', read);
      onError(error);
    }
  };
  stream.on('data', read);
  stream.on('error', onError);
}

function retainRemainder(buffer, consumed, length) {
  if (consumed === length) return Buffer.alloc(0);
  return buffer.copyWithin(0, consumed, length);
}
