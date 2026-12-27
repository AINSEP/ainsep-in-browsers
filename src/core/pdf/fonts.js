import { glyphText } from './glyphs.js';
import { createReader, readValue } from './syntax.js';

// The widths of the standard fonts are not in the file. Half the font size is close to their average.
const usualWidth = 500;
// Widths are thousandths of the font size, except in a font that brings its own scale.
const usualScale = 0.001;
// Without a named encoding, a font uses the oldest one. It equals ASCII up to code 126, except for two quotes.
const oldQuotes = { 39: '’', 96: '‘' }; // These codes are the straight quotes of ASCII.
// Its other characters start at code 161. The mark stands for the codes without a character.
const firstSpecial = 161;
const special = "¡¢£⁄¥ƒ§¤'“«‹›ﬁﬂ�–†‡·�¶•‚„”»…‰�¿�`´ˆ˜¯˘˙¨�˚¸�˝˛ˇ—����������������Æ�ª����ŁØŒº�����æ���ı��łøœß";

// Only these encodings of composite fonts use two bytes for every character. Others mix lengths. This matches their names.
const twoByteEncoding = /^\/(?:Identity|Uni\w+-UCS2)-[HV]$/;

/** Prepares a font. Its `read` splits a PDF string into characters. Their text is undefined if the file does not tell it. */
export async function openFont(file, value) {
  const font = value instanceof Map ? value : new Map(); // A damaged file can lack a font. Its text is unknown.
  const composite = file.get(font, '/Subtype') === '/Type0';
  const texts = readUnicodeMap(await file.content(font.get('/ToUnicode')), file.work);
  const text = composite ? compositeText(file, font, texts) : simpleText(file, font, texts);
  const width = composite ? compositeWidth(file, font) : simpleWidth(file, font);
  const scale = file.list(font.get('/FontMatrix'))[0] ?? usualScale;
  const size = composite ? 2 : 1; // Bytes for each character.
  function* read(bytes) {
    for (let at = 0; at < bytes.length; at += size) {
      const code = codeOf(bytes.slice(at, at + size));
      yield { text: knownText(text(code)), width: width(code) * scale, space: size === 1 && code === 32 }; // 32 is the space.
    }
  }
  return { read };
}

// Some files map a character to a control code, a private code or a replacement mark, which all say nothing about it.
function knownText(text) {
  const plain = text?.replace(/[\t\n\r]/g, ' '); // White space inside a line of text is a space.
  return plain === undefined || /[\p{Cc}\p{Co}\p{Cs}\ufffd]/u.test(plain) ? undefined : plain; // The categories of such codes.
}

function codeOf(bytes) {
  let code = 0;
  for (const byte of bytes) code = code * 256 + byte.charCodeAt(0); // Each byte has 256 values, the first counts most.
  return code;
}

// The map lists which text each character code stands for.
function readUnicodeMap(source, work) {
  const texts = new Map();
  const reader = createReader(source);
  let operands = [];
  const sections = {
    endbfchar: () => {
      for (let at = 0; at + 1 < operands.length; at += 2) texts.set(codeIn(operands[at]), wideText(operands[at + 1]));
    },
    endbfrange: () => {
      // Each range has three parts: its first code, its last code and the text.
      for (let at = 0; at + 2 < operands.length; at += 3) {
        work.check();
        addRange(texts, operands.slice(at, at + 3));
      }
    },
  };
  for (let value = readValue(reader); value !== undefined; value = readValue(reader)) {
    if (value.op) {
      work.check();
      sections[value.op]?.();
      operands = [];
    } else {
      operands.push(value);
    }
  }
  return texts;
}

const codeIn = (value) => codeOf(value.bytes ?? '');

// The text is UTF-16 with the high byte first. In a damaged map it can be missing, which leaves the character unknown.
function wideText(value) {
  if (value?.bytes === undefined) return undefined;
  // Two bytes make one unit. One character stands for a few of them, so a longer text is damaged.
  const units = value.bytes.slice(0, 100).match(/[^]{2}/g) ?? [];
  return String.fromCharCode(...units.map(codeOf));
}

/**
 * @param {Map<number, string | undefined>} texts
 * @param {any[]} range
 */
function addRange(texts, [first, last, target]) {
  const start = codeIn(first);
  // A damaged range could name billions of codes, while a real one stays within two bytes.
  const count = Math.min(codeIn(last) - start, 0xffff);
  for (let index = 0; index <= count; index++) {
    texts.set(start + index, Array.isArray(target) ? wideText(target[index]) : followingText(target, index));
  }
}

// Codes that follow each other stand for characters that follow each other, so only the last unit counts up.
function followingText(target, index) {
  const text = wideText(target);
  return text && text.slice(0, -1) + String.fromCharCode(text.charCodeAt(text.length - 1) + index);
}

const compositeText = (file, font, texts) =>
  twoByteEncoding.test(file.get(font, '/Encoding')) ? (character) => texts.get(character) : () => undefined;

function simpleText(file, font, texts) {
  const encoding = file.get(font, '/Encoding');
  const base = typeof encoding === 'string' ? encoding : file.get(encoding, '/BaseEncoding');
  const named = hasOwnNames(file, font) ? new Map() : differences(file.list(file.get(encoding, '/Differences')));
  const standard = hasOwnCodes(file, font, base) ? () => undefined : standardText(base);
  return (character) =>
    texts.get(character) ?? (named.has(character) ? glyphText(named.get(character)) : standard(character));
}

// A Type 3 font draws its characters itself and can give them any name.
const hasOwnNames = (file, font) => file.get(font, '/Subtype') === '/Type3';

// The codes of these fonts mean something only inside the font: symbols, or letters in an order of their own.
function hasOwnCodes(file, font, base) {
  if (!font.size || hasOwnNames(file, font)) return true;
  if (base) return false;
  const symbolic = file.get(file.get(font, '/FontDescriptor'), '/Flags') & 4; // The bit for a font with its own codes.
  return Boolean(symbolic) || /Symbol|Dingbats/.test(file.get(font, '/BaseFont')); // Two standard fonts hold symbols.
}

function standardText(base) {
  if (!base) return oldText;
  const decoder = new TextDecoder(base === '/MacRomanEncoding' ? 'macintosh' : 'windows-1252');
  return (character) => decoder.decode(Uint8Array.of(character));
}

function oldText(character) {
  if (character < 127) return oldQuotes[character] ?? String.fromCharCode(character); // ASCII text ends before this code.
  return special[character - firstSpecial];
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
  const widths = file.list(font.get('/Widths'));
  const missing = file.get(file.get(font, '/FontDescriptor'), '/MissingWidth') || usualWidth;
  return (character) => widths[character - first] ?? missing;
}

function compositeWidth(file, font) {
  const [descendant] = file.list(font.get('/DescendantFonts'));
  const usual = file.get(descendant, '/DW') ?? 1000; // The PDF standard names this width when the font does not.
  const widths = new Map();
  const values = file.list(descendant?.get('/W'));
  for (let at = 0; at < values.length;) {
    file.work.check();
    at += addWidths(widths, values.slice(at, at + 3)); // At most three values belong together.
  }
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
  // Two-byte codes end here, which bounds the range in a damaged file.
  for (let character = Math.max(first, 0); character <= Math.min(second, 0xffff); character++)
    widths.set(character, third);
  return 3; // This form has three values.
}
