// The parts of PDF syntax that a text reader needs. The source is a string with one character per byte.
// Names keep their slash ('/Type'), dictionaries become maps, references become { ref } and strings become { bytes }.
// Anything else, such as an operator in page content, becomes { op }.

// Each pattern is sticky, so it matches only at the current position. PDF counts the null character as white space.
const patterns = {
  space: /(?:[\0\t\n\f\r ]|%[^\r\n]*)+/y, // White space and comments.
  reference: /(\d+)[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R(?![^\0\t\n\f\r ()<>[\]{}/%])/y, // Such as 12 0 R.
  number: /[+-]?(?:\d+\.?\d*|\.\d+)/y, // It can start or end with its point.
  name: /\/[^\0\t\n\f\r ()<>[\]{}/%]*/y, // It ends at white space or a bracket.
  hex: /<([\dA-Fa-f\0\t\n\f\r ]*)>/y, // White space between the digits does not count.
  word: /[^\0\t\n\f\r ()<>[\]{}/%]+/y, // It ends where a name does.
  // The data of an image inside page content ends at this mark, with white space on both sides.
  image: /[^]*?[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/y,
};
// A backslash in a string starts one of these, an octal character code, or a line break that does not count.
const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

// A damaged file can open brackets without end. Real files nest only a few levels.
const deepest = 500;

/** A reader is the source, the position of the next value and the number of open brackets around it. */
export const createReader = (source, at = 0) => ({ source, at, depth: 0 });

function take(reader, name) {
  const pattern = patterns[name];
  pattern.lastIndex = reader.at;
  const found = pattern.exec(reader.source);
  if (found) reader.at = pattern.lastIndex;
  return found;
}

export function takeText(reader, text) {
  const found = reader.source.startsWith(text, reader.at);
  if (found) reader.at += text.length;
  return found;
}

/** Skips opaque image data and reports whether the image had an end marker. */
export function skipImage(reader) {
  if (take(reader, 'image')) return true;
  reader.at = reader.source.length;
  return false;
}

/** @returns {any} The next value, or undefined at the end. */
export function readValue(reader) {
  take(reader, 'space');
  if (reader.at >= reader.source.length) return undefined;
  if (reader.depth < deepest) {
    if (takeText(reader, '<<')) return dictionary(readList(reader, '>>'));
    if (takeText(reader, '[')) return readList(reader, ']');
  }
  if (takeText(reader, '(')) return { bytes: readLiteral(reader) };
  return readSimple(reader);
}

function readSimple(reader) {
  const hex = take(reader, 'hex');
  if (hex) return { bytes: hexBytes(hex[1]) };
  const name = take(reader, 'name');
  if (name) return plainName(name[0]);
  const reference = take(reader, 'reference');
  if (reference) return { ref: Number(reference[1]) };
  const number = take(reader, 'number');
  if (number) return Number(number[0]);
  // A closing bracket is not part of a word. Take it alone, so that a damaged file cannot stop the reader.
  return { op: take(reader, 'word')?.[0] ?? (takeText(reader, '>>') ? '>>' : reader.source[reader.at++]) };
}

function readList(reader, end) {
  const values = [];
  reader.depth++;
  for (let value = readValue(reader); value !== undefined && value.op !== end; value = readValue(reader)) {
    values.push(value);
  }
  reader.depth--;
  return values;
}

// Parentheses inside a string need no escape if they come in pairs.
function readLiteral(reader) {
  let text = '';
  for (let depth = 1; reader.at < reader.source.length;) {
    const character = reader.source[reader.at++];
    if (character === '(') depth++;
    if (character === ')') depth--;
    if (depth === 0) break;
    text += character === '\\' ? readEscape(reader) : character;
  }
  return text;
}

function readEscape(reader) {
  const { source, at } = reader;
  const octal = /^[0-7]{1,3}/.exec(source.slice(at, at + 3)); // An octal code has one to three digits.
  if (octal) {
    reader.at += octal[0].length;
    return String.fromCharCode(Number.parseInt(octal[0], 8) % 256); // Octal digits are base 8, and a byte has 256 values.
  }
  if (takeText(reader, '\r\n') || takeText(reader, '\n') || takeText(reader, '\r')) return '';
  reader.at++;
  return escapes[source[at]] ?? source[at] ?? '';
}

function dictionary(values) {
  const entries = new Map();
  for (let index = 0; index + 1 < values.length; index += 2) entries.set(values[index], values[index + 1]);
  return entries;
}

/** Turns hexadecimal digits into bytes. A missing last digit counts as zero. */
export function hexBytes(digits) {
  const pairs = digits.replace(/[^\dA-Fa-f]/g, '').match(/..?/g) ?? []; // Two digits make one byte.
  return pairs.map((pair) => String.fromCharCode(Number.parseInt(pair.padEnd(2, '0'), 16))).join('');
}

function plainName(name) {
  // A name can hold any byte as a number sign and two hexadecimal digits.
  return name.replace(/#([\dA-Fa-f]{2})/g, (_, digits) => hexBytes(digits));
}
