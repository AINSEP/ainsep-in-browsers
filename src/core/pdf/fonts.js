import { glyphText } from './glyphs.js';
import { createReader, readValue } from './syntax.js';

// The widths of the standard fonts are not in the file. Half the font size is close to their average.
const usualWidth = 500;
// Widths are thousandths of the font size, except in a font that brings its own scale.
const usualScale = 0.001;
// Without a named encoding, these codes differ from the Windows one: curly quotes, ligatures and dashes.
const standardCodes = {
  0x27: '’',
  0x60: '‘',
  0xae: 'fi',
  0xaf: 'fl',
  0xb1: '–',
  0xd0: '—',
  0xb7: '•',
  0xaa: '“',
  0xba: '”',
};

/** Prepares a font. Its `read` splits a PDF string into characters with their text, width and code. */
export async function openFont(file, font) {
  const composite = file.get(font, '/Subtype') === '/Type0';
  const map = readUnicodeMap(await file.content(font?.get('/ToUnicode')));
  const text = composite ? (code) => map.texts.get(code) : simpleText(file, font, map.texts);
  const width = composite ? compositeWidth(file, font) : simpleWidth(file, font);
  const scale = file.list(font?.get('/FontMatrix'))[0] ?? usualScale;
  // Composite fonts nearly always use two bytes for a character, and the map says so when they do not.
  const size = composite ? (map.size ?? 2) : 1;
  function* read(bytes) {
    for (let at = 0; at < bytes.length; at += size) {
      const code = codeOf(bytes.slice(at, at + size));
      yield { code, text: text(code), width: width(code) * scale, space: size === 1 && code === 32 }; // 32 is the space.
    }
  }
  return { read };
}

function codeOf(bytes) {
  let code = 0;
  for (const byte of bytes) code = code * 256 + byte.charCodeAt(0); // Each byte has 256 values, the first counts most.
  return code;
}

// The map lists which text each character code stands for.
function readUnicodeMap(source) {
  const texts = new Map();
  let size;
  const reader = createReader(source);
  let operands = [];
  const sections = {
    endcodespacerange: () => {
      size = operands[0]?.bytes?.length;
    },
    endbfchar: () => {
      for (let at = 0; at + 1 < operands.length; at += 2) texts.set(code(operands[at]), wideText(operands[at + 1]));
    },
    endbfrange: () => {
      for (let at = 0; at + 2 < operands.length; at += 3) addRange(texts, operands.slice(at, at + 3)); // First, last, text.
    },
  };
  for (let value = readValue(reader); value !== undefined; value = readValue(reader)) {
    if (value.op) {
      sections[value.op]?.();
      operands = [];
    } else {
      operands.push(value);
    }
  }
  return { texts, size };
}

const code = (value) => codeOf(value.bytes ?? '');

// The text is UTF-16 with the high byte first.
function wideText(value) {
  const { bytes = '' } = value;
  const units = bytes.match(/[^]{2}/g) ?? []; // Two bytes make one unit.
  return String.fromCharCode(...units.map(codeOf));
}

/**
 * @param {Map<number, string>} texts
 * @param {any[]} range
 */
function addRange(texts, [first, last, target]) {
  const start = code(first);
  // A damaged range could name billions of codes, while a real one stays within two bytes.
  const count = Math.min(code(last) - start, 0xffff);
  for (let index = 0; index <= count; index++) {
    texts.set(start + index, Array.isArray(target) ? wideText(target[index] ?? {}) : followingText(target, index));
  }
}

// Codes that follow each other stand for characters that follow each other, so only the last unit counts up.
function followingText(target, index) {
  const text = wideText(target);
  return text && text.slice(0, -1) + String.fromCharCode(text.charCodeAt(text.length - 1) + index);
}

function simpleText(file, font, texts) {
  const encoding = file.get(font, '/Encoding');
  const base = typeof encoding === 'string' ? encoding : file.get(encoding, '/BaseEncoding');
  const decoder = new TextDecoder(base === '/MacRomanEncoding' ? 'macintosh' : 'windows-1252');
  const special = base ? {} : standardCodes;
  const names = differences(file.list(encoding instanceof Map ? encoding.get('/Differences') : undefined));
  return (character) =>
    texts.get(character) ??
    (names.has(character)
      ? glyphText(names.get(character))
      : (special[character] ?? decoder.decode(Uint8Array.of(character))));
}

// The list holds a code followed by the names of the characters from that code on.
function differences(values) {
  const names = new Map();
  let next = 0;
  for (const value of values) {
    if (typeof value === 'number') next = value;
    else names.set(next++, String(value));
  }
  return names;
}

function simpleWidth(file, font) {
  const first = file.get(font, '/FirstChar') ?? 0;
  const widths = file.list(font?.get('/Widths'));
  const missing = file.get(file.get(font, '/FontDescriptor'), '/MissingWidth') || usualWidth;
  return (character) => widths[character - first] ?? missing;
}

function compositeWidth(file, font) {
  const [descendant] = file.list(font.get('/DescendantFonts'));
  const usual = file.get(descendant, '/DW') ?? 1000; // The PDF standard names this width when the font does not.
  const widths = new Map();
  const values = file.list(descendant?.get('/W'));
  for (let at = 0; at < values.length;) at += addWidths(widths, values.slice(at, at + 3)); // At most three values belong together.
  return (character) => widths.get(character) ?? usual;
}

/**
 * Adds an entry: a first code with a list of widths, or a first and a last code with the width that they share.
 * @param {Map<number, number>} widths
 * @param {any[]} entry
 * @returns {number} How many values the entry takes.
 */
function addWidths(widths, [first, second, third]) {
  if (Array.isArray(second)) {
    second.forEach((width, index) => widths.set(first + index, width));
    return 2;
  }
  for (let character = first; character <= Math.min(second, 0xffff); character++) widths.set(character, third); // Two-byte codes end here.
  return 3; // This form has three values.
}
