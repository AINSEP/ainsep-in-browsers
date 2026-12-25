import { decodeStream } from './streams.js';
import { createReader, readValue, takeText } from './syntax.js';

const encrypted = /\/Encrypt[\0\t\n\f\r ]*(?:\d+[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R|<<)/; // A reference or a dictionary.

/**
 * Opens the objects of a PDF file.
 * It finds them by scanning the file instead of reading its index, which also works for a file with a damaged index.
 */
export async function openPdf(source, work) {
  if (encrypted.test(source)) throw new Error('This PDF is encrypted, so its text cannot be read.');
  const objects = scanObjects(source, work);
  const file = createFile(objects, work);
  for (const object of objects.values()) await unpack(file, objects, object);
  return { ...file, root: file.resolve(lastValue(source, '/Root')), info: file.resolve(lastValue(source, '/Info')) };
}

// The end of the file names its main objects. Each edit appends a new end, so the last one counts.
function lastValue(source, name) {
  const at = source.lastIndexOf(name);
  return at < 0 ? undefined : readValue(createReader(source, at + name.length));
}

function scanObjects(source, work) {
  const objects = new Map();
  // An object starts with its number and generation. The bounds keep a file full of digits from slowing the search.
  const starts = /(?<!\d)(\d{1,10})[\0\t\n\f\r ]{1,9}\d{1,5}[\0\t\n\f\r ]{1,9}obj(?![a-z])/g;
  const lengthOf = streamLengths(source, work);
  // A later copy replaces an earlier one, because edits are appended.
  for (let match = starts.exec(source); match; match = starts.exec(source)) {
    work.check();
    const reader = createReader(source, starts.lastIndex);
    const value = readObject(reader);
    objects.set(Number(match[1]), { at: match.index, read: () => value });
    // Skip opaque stream data, or a value followed by its end mark. A damaged value can consume later objects.
    if (value?.dictionary) starts.lastIndex = afterStream(value, lengthOf);
    else if (readValue(reader)?.op === 'endobj') starts.lastIndex = reader.at;
  }
  return objects;
}

function readObject(reader) {
  const value = readValue(reader);
  if (!(value instanceof Map)) return value;
  const afterValue = reader.at;
  if (readValue(reader)?.op !== 'stream') {
    reader.at = afterValue;
    return value;
  }
  if (!takeText(reader, '\r\n')) takeText(reader, '\n');
  return { dictionary: value, source: reader.source, start: reader.at };
}

function streamLengths(source, work) {
  let lengths;
  return (value, stream) => {
    if (value?.ref === undefined) return value;
    // The length may be an object after the stream. Index integer objects only, once and only when needed.
    lengths ??= integerObjects(source, work);
    // The same number can occur inside attached content. Only use a length that reaches an end mark.
    return lengths.get(value.ref)?.findLast((length) => statedStreamEnd(stream, length) !== undefined);
  };
}

function integerObjects(source, work) {
  // A length object is an integer between obj and endobj. Whitespace and PDF comments may separate it.
  const integers =
    /(?<!\d)(\d{1,10})[\0\t\n\f\r ]{1,9}\d{1,5}[\0\t\n\f\r ]{1,9}obj(?:[\0\t\n\f\r ]|%[^\r\n]*(?=[\r\n]|$))+(\d{1,10})(?:[\0\t\n\f\r ]|%[^\r\n]*(?=[\r\n]|$))+endobj\b/g;
  const lengths = new Map();
  for (const match of source.matchAll(integers)) {
    work.check();
    const ref = Number(match[1]);
    const candidates = lengths.get(ref) ?? [];
    candidates.push(Number(match[2]));
    lengths.set(ref, candidates);
  }
  return lengths;
}

function afterStream(stream, lengthOf) {
  const { source, start, dictionary } = stream;
  const stated = statedStreamEnd(stream, lengthOf(dictionary.get('/Length'), stream));
  if (stated !== undefined) return stated;
  // If the stream is truncated, its endobj or the next object's endobj can arrive before any endstream.
  const ending = /endstream|[\r\n][\t ]*endobj\b/g;
  ending.lastIndex = start;
  return ending.exec(source)?.[0] === 'endstream' ? ending.lastIndex : start;
}

function createFile(objects, work) {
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
    work.check();
    const stream = resolve(value);
    if (!stream?.dictionary) return '';
    const { dictionary } = stream;
    // A predictor rearranges the data to pack it better. Text rarely uses one.
    const rearranged = list(dictionary.get('/DecodeParms')).some((settings) => get(settings, '/Predictor') > 1);
    const filters = rearranged ? ['/Predictor'] : list(dictionary.get('/Filter'));
    return decodeStream(streamData(stream, get(dictionary, '/Length')), filters, work);
  }

  const all = () => [...objects.keys()].map((ref) => resolve({ ref }));
  return { work, resolve, get, list, content, all };
}

function statedStreamEnd({ source, start }, length) {
  if (!Number.isSafeInteger(length) || length < 0) return undefined;
  const stated = start + length;
  // The data itself can hold the end mark, so trust the length if the mark follows it. A line break can come between.
  if (/^[\r\n]*endstream/.test(source.slice(stated, stated + 11))) return stated; // The mark has 9 characters.
  return undefined;
}

function streamData(stream, length) {
  const { source, start } = stream;
  const stated = statedStreamEnd(stream, length);
  if (stated !== undefined) return source.slice(start, stated);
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
