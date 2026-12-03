import { endianness } from 'node:os';
import { maxMessageBytes } from '../chrome-extension/protocol/tools.js';

const littleEndian = endianness() === 'LE';

export function encodeMessage(message, native = false) {
  const bytes = Buffer.from(JSON.stringify(message));
  if (!bytes.length || bytes.length > maxMessageBytes) throw new Error('Ainsep message exceeds the size limit.');
  if (!native) return Buffer.concat([bytes, Buffer.from('\n')]);
  const header = Buffer.alloc(4);
  if (littleEndian) header.writeUInt32LE(bytes.length);
  else header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

export function readMessages(stream, { native = false, onMessage, onError }) {
  let pending = Buffer.alloc(0);
  const read = (chunk) => {
    try {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        if (native && pending.length < 4) break;
        const offset = native ? 4 : 0;
        const length = native
          ? (littleEndian ? pending.readUInt32LE() : pending.readUInt32BE())
          : pending.indexOf(10);
        if (length > maxMessageBytes || length === 0) throw new Error('Invalid Ainsep message length.');
        if (length < 0 || pending.length < length + offset) break;
        const message = JSON.parse(pending.subarray(offset, offset + length).toString());
        pending = pending.subarray(length + (native ? offset : 1));
        onMessage(message);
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
