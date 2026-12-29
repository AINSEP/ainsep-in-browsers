import { openPdfEncryption } from './encryption.js';
import { decodeStream } from './streams.js';
import { createReader, readValue, takeText } from './syntax.js';

/**
 * Opens the objects of a PDF file.
 * It finds them by scanning the file instead of reading its index, which also works for a file with a damaged index.
 * @param {string} source
 * @param {ReturnType<typeof import('./work.js').createWork>} work
 * @param {SubtleCrypto} [subtle]
 */
export async function openPdf(source, work, subtle) {
  const { objects, trailer } = scanObjects(source, work);
  const file = createFile(objects, work);
  if (trailer.has('/Encrypt')) {
    const dictionary = file.resolve(trailer.get('/Encrypt'));
    file.encryption = await openPdfEncryption(file, dictionary, subtle);
  }
  for (const object of objects.values()) await unpack(file, objects, object);
  const root = entry('/Root');
  const info = entry('/Info');
  function entry(name) {
    return trailer.get(name) ?? (file.encryption ? undefined : lastValue(source, name));
  }
  const title = await titleBytes(file, objects, info);
  return { ...file, root: file.resolve(root), title };
}

async function titleBytes(file, objects, info) {
  const dictionary = file.resolve(info);
  const title = dictionary instanceof Map ? dictionary.get('/Title') : undefined;
  const bytes = file.resolve(title)?.bytes;
  // Strings inside an object stream were already decrypted with the stream.
  const packed = objects.get(title?.ref ?? info?.ref)?.packed;
  if (bytes === undefined || !file.encryption?.string || packed) return bytes;
  return unlock(bytes, file.encryption, file.work);
}

// The end of the file names its main objects. Each edit appends a new end, so the last one counts.
function lastValue(source, name) {
  const at = source.lastIndexOf(name);
  return at < 0 ? undefined : readValue(createReader(source, at + name.length));
}

function scanObjects(source, work) {
  const objects = new Map();
  const trailer = new Map();
  // Match bounded object headers, trailer keywords outside names, and comments that may contain either.
  const starts =
    /(?<!\d)(\d{1,10})[\0\t\n\f\r ]{1,9}\d{1,5}[\0\t\n\f\r ]{1,9}obj(?![a-z])|(?<![^\0\t\n\f\r ])trailer(?=[\0\t\n\f\r <])|%[^\r\n]*/g;
  const lengthOf = streamLengths(source, work);
  for (let match = starts.exec(source); match; match = starts.exec(source)) {
    work.check();
    const reader = createReader(source, starts.lastIndex);
    if (match[1]) {
      const value = readObject(reader);
      objects.set(Number(match[1]), { at: match.index, read: () => value });
      starts.lastIndex = afterObject(reader, value, { lengthOf, afterHeader: starts.lastIndex });
      if (value?.dictionary?.get('/Type') === '/XRef') updateTrailer(trailer, value.dictionary);
    } else if (match[0] === 'trailer') {
      const value = readValue(reader);
      if (value instanceof Map) {
        updateTrailer(trailer, value);
        starts.lastIndex = reader.at;
      }
    }
  }
  return { objects, trailer };
}

function updateTrailer(trailer, value) {
  // Incremental edits append another trailer. It can omit keys that the preceding one already supplied.
  for (const name of ['/Root', '/Info', '/Encrypt']) {
    const entry = value.get(name);
    if (entry !== undefined && entry?.op !== 'null') trailer.set(name, entry);
  }
}

function afterObject(reader, value, { lengthOf, afterHeader }) {
  // Skip opaque stream data, or a value followed by its end mark. A damaged value can consume later objects.
  if (value?.dictionary) return afterStream(value, lengthOf);
  return readValue(reader)?.op === 'endobj' ? reader.at : afterHeader;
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

  const all = () => [...objects.keys()].map((ref) => resolve({ ref }));
  const file = { work, resolve, get, list, all, encryption: undefined, content: (value) => readContent(file, value) };
  return file;
}

async function readContent(file, value) {
  const { work, resolve, get, list, encryption } = file;
  work.check();
  const stream = resolve(value);
  if (!stream?.dictionary) return '';
  const { dictionary } = stream;
  const filters = list(dictionary.get('/Filter'));
  const settings = list(dictionary.get('/DecodeParms'));
  const length = get(dictionary, '/Length');
  let data = streamData(stream, length);
  if (encryption) {
    const filter = filters[0] === '/Crypt' ? explicitCryptFilter(file, filters, settings) : undefined;
    if (encryption.stream(get(dictionary, '/Type'), filter)) data = await unlock(data, encryption, work);
  }
  // A predictor rearranges the data to pack it better. Text rarely uses one.
  const rearranged = settings.some((setting) => get(setting, '/Predictor') > 1);
  return decodeStream(data, rearranged ? ['/Predictor'] : filters, work);
}

function explicitCryptFilter(file, filters, settings) {
  filters.shift();
  return file.get(settings.shift(), '/Name') ?? '/Identity';
}

async function unlock(data, encryption, work) {
  let clear;
  try {
    clear = await encryption.decrypt(data);
  } catch {
    work.check();
    work.problems.add('damaged');
    return '';
  }
  work.check();
  return clear;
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
    if (!(objects.get(ref)?.at > at))
      objects.set(ref, { at, packed: true, read: () => readValue(createReader(text, start)) });
  }
}
