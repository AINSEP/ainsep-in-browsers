import { hexBytes } from './syntax.js';

/** Turns bytes into a string with one character per byte, so that positions and byte values stay the same. */
export function byteString(bytes) {
  let text = '';
  const step = 32_768; // A call accepts a limited number of arguments.
  for (let at = 0; at < bytes.length; at += step) text += String.fromCharCode(...bytes.subarray(at, at + step));
  return text;
}

const filters = {
  '/FlateDecode': inflate,
  '/ASCII85Decode': ascii85,
  '/ASCIIHexDecode': (data) => hexBytes(data.split('>')[0]),
};

/** Undoes the filters of a stream. Returns an empty string for a filter that is not supported, such as one for images. */
export async function decodeStream(data, names) {
  let text = data;
  for (const name of names) {
    if (!filters[name]) return '';
    text = await filters[name](text);
  }
  return text;
}

async function inflate(data) {
  const unpacked = new Blob([Uint8Array.from(data, (character) => character.charCodeAt(0))])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'));
  let text = '';
  try {
    for await (const chunk of chunks(unpacked.getReader())) text += byteString(chunk);
  } catch {
    // The data is damaged or cut short. Keep the part that was unpacked before that.
  }
  return text;
}

async function* chunks(reader) {
  for (let part = await reader.read(); !part.done; part = await reader.read()) yield part.value;
}

function ascii85(data) {
  const digits = data
    .split('~')[0]
    .replace(/[^!-uz]/g, '')
    .replaceAll('z', '!!!!!'); // z stands for four zero bytes.
  let text = '';
  for (let at = 0; at < digits.length; at += 5) text += fourBytes(digits.slice(at, at + 5)); // Five digits make four bytes.
  return text;
}

function fourBytes(digits) {
  let value = 0;
  // Each digit counts in base 85 from the exclamation mark, which is character 33. A short last group ends with u.
  for (const digit of digits.padEnd(5, 'u')) value = value * 85 + digit.charCodeAt(0) - 33;
  // One byte is 256 values, and the first of the four counts the most.
  const bytes = [3, 2, 1, 0].map((power) => Math.floor(value / 256 ** power) % 256);
  return String.fromCharCode(...bytes.slice(0, digits.length - 1));
}
