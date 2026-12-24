import { decodeStream } from './streams.js';
import { createReader, readValue, takeText } from './syntax.js';

const encrypted = /\/Encrypt[\0\t\n\f\r ]*(?:\d+[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R|<<)/; // A reference or a dictionary.

/**
 * Opens the objects of a PDF file.
 * It finds them by scanning the file instead of reading its index, which also works for a file with a damaged index.
 */
export async function openPdf(source) {
  if (encrypted.test(source)) throw new Error('This PDF is encrypted, so its text cannot be read.');
  const objects = scanObjects(source);
  const file = createFile(objects);
  for (const object of objects.values()) await unpack(file, objects, object);
  // The end of the file names its main objects. Each edit appends a new end, so the last one counts.
  const root = [...source.matchAll(/\/Root[\0\t\n\f\r ]+(\d+)/g)].at(-1);
  const info = [...source.matchAll(/\/Info[\0\t\n\f\r ]+(\d+)/g)].at(-1);
  return { ...file, root: file.resolve({ ref: Number(root?.[1]) }), info: file.resolve({ ref: Number(info?.[1]) }) };
}

function scanObjects(source) {
  const objects = new Map();
  // An object starts with its number and generation. A later copy replaces an earlier one, because edits are appended.
  for (const match of source.matchAll(/(\d+)[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+obj(?![a-z])/g)) {
    const at = match.index;
    objects.set(Number(match[1]), { at, read: () => readObject(source, at + match[0].length) });
  }
  return objects;
}

function readObject(source, start) {
  const reader = createReader(source, start);
  const value = readValue(reader);
  if (!(value instanceof Map) || readValue(reader)?.op !== 'stream') return value;
  if (!takeText(reader, '\r\n')) takeText(reader, '\n');
  return { dictionary: value, source, start: reader.at };
}

function createFile(objects) {
  const values = new Map();

  /** Follows a reference to its object. A missing object counts as undefined, as the PDF standard asks. */
  function resolve(value) {
    if (value?.ref === undefined) return value;
    if (!values.has(value.ref)) values.set(value.ref, objects.get(value.ref)?.read());
    return values.get(value.ref);
  }

  function get(dictionary, name) {
    return dictionary instanceof Map ? resolve(dictionary.get(name)) : undefined;
  }

  function list(value) {
    const found = resolve(value);
    if (found === undefined) return [];
    return (Array.isArray(found) ? found : [found]).map(resolve);
  }

  /** Reads a stream. Returns an empty string if the value is no stream or uses an unsupported filter. */
  async function content(value) {
    const stream = resolve(value);
    if (!stream?.dictionary) return '';
    return decodeStream(streamData(stream, get(stream.dictionary, '/Length')), list(stream.dictionary.get('/Filter')));
  }

  const all = () => [...objects.keys()].map((ref) => resolve({ ref }));
  return { resolve, get, list, content, all };
}

function streamData({ source, start }, length) {
  const stated = start + length;
  // The data itself can hold the end mark, so trust the length if the mark follows it. A line break can come between.
  if (/^[\r\n]*endstream/.test(source.slice(stated, stated + 11))) return source.slice(start, stated); // The mark has 9 characters.
  const marked = source.indexOf('endstream', start);
  // The line break before the mark is not data, and compressed data with extra bytes at its end cannot be unpacked.
  return source.slice(start, marked < 0 ? source.length : marked).replace(/\r?\n$/, '');
}

// Newer files pack most objects into compressed streams, which start with the number and position of each object.
async function unpack(file, objects, { at, read }) {
  const stream = read();
  if (file.get(stream?.dictionary, '/Type') !== '/ObjStm') return;
  const text = await file.content(stream);
  const first = file.get(stream.dictionary, '/First');
  const reader = createReader(text.slice(0, first));
  for (let ref = readValue(reader); ref !== undefined; ref = readValue(reader)) {
    const start = first + readValue(reader);
    if (!(objects.get(ref)?.at > at)) objects.set(ref, { at, read: () => readValue(createReader(text, start)) });
  }
}
