// A font can name its characters instead of numbering them. Most names are the character itself or a letter with an
// accent, so only the others are listed. The full list has thousands of names, mostly for scripts that use Unicode maps.
const named = new Map(
  Object.entries({
    space: ' ',
    exclam: '!',
    quotedbl: '"',
    numbersign: '#',
    dollar: '$',
    percent: '%',
    ampersand: '&',
    quotesingle: "'",
    parenleft: '(',
    parenright: ')',
    asterisk: '*',
    plus: '+',
    comma: ',',
    hyphen: '-',
    period: '.',
    slash: '/',
    zero: '0',
    one: '1',
    two: '2',
    three: '3',
    four: '4',
    five: '5',
    six: '6',
    seven: '7',
    eight: '8',
    nine: '9',
    colon: ':',
    semicolon: ';',
    less: '<',
    equal: '=',
    greater: '>',
    question: '?',
    at: '@',
    bracketleft: '[',
    backslash: '\\',
    bracketright: ']',
    asciicircum: '^',
    underscore: '_',
    grave: '`',
    braceleft: '{',
    bar: '|',
    braceright: '}',
    asciitilde: '~',
    quoteleft: '‘',
    quoteright: '’',
    quotedblleft: '“',
    quotedblright: '”',
    quotesinglbase: '‚',
    quotedblbase: '„',
    guillemotleft: '«',
    guillemotright: '»',
    guilsinglleft: '‹',
    guilsinglright: '›',
    endash: '–',
    emdash: '—',
    bullet: '•',
    ellipsis: '…',
    dagger: '†',
    daggerdbl: '‡',
    perthousand: '‰',
    trademark: '™',
    copyright: '©',
    registered: '®',
    degree: '°',
    section: '§',
    paragraph: '¶',
    periodcentered: '·',
    minus: '−',
    multiply: '×',
    divide: '÷',
    plusminus: '±',
    fraction: '⁄',
    onehalf: '½',
    onequarter: '¼',
    threequarters: '¾',
    onesuperior: '¹',
    twosuperior: '²',
    threesuperior: '³',
    ordfeminine: 'ª',
    ordmasculine: 'º',
    mu: 'µ',
    Euro: '€',
    cent: '¢',
    sterling: '£',
    yen: '¥',
    florin: 'ƒ',
    currency: '¤',
    exclamdown: '¡',
    questiondown: '¿',
    logicalnot: '¬',
    brokenbar: '¦',
    nbspace: ' ',
    sfthyphen: '',
    fi: 'fi',
    fl: 'fl',
    ff: 'ff',
    ffi: 'ffi',
    ffl: 'ffl',
    AE: 'Æ',
    ae: 'æ',
    OE: 'Œ',
    oe: 'œ',
    Oslash: 'Ø',
    oslash: 'ø',
    germandbls: 'ß',
    dotlessi: 'ı',
    Lslash: 'Ł',
    lslash: 'ł',
    Eth: 'Ð',
    eth: 'ð',
    Thorn: 'Þ',
    thorn: 'þ',
  }),
);
// Unicode has a separate mark for each accent, which joins the letter before it.
const accents = {
  acute: '\u0301',
  grave: '\u0300',
  circumflex: '\u0302',
  dieresis: '\u0308',
  tilde: '\u0303',
  ring: '\u030a',
  cedilla: '\u0327',
  caron: '\u030c',
  macron: '\u0304',
  breve: '\u0306',
  ogonek: '\u0328',
  dotaccent: '\u0307',
};

/** Returns the text of a glyph name such as '/eacute', or undefined for an unknown one. */
export function glyphText(name) {
  if (name === '/.notdef') return ''; // This name stands for no character.
  // A period starts a variant of the same character, and an underscore joins characters.
  const [base] = name.slice(1).split('.');
  const parts = base.split('_').map(partText);
  return parts.includes(undefined) ? undefined : parts.join('');
}

function partText(part) {
  if (part.length === 1) return part;
  const code = /^(?:uni([\dA-F]{4})|u([\dA-F]{4,6}))$/.exec(part); // Names such as uni00E9 hold the Unicode number.
  if (code) return unicodeText(Number.parseInt(code[1] ?? code[2], 16)); // The number is hexadecimal.
  return named.get(part) ?? accented(part);
}

function accented(part) {
  const accent = accents[part.slice(1)];
  return accent ? `${part[0]}${accent}`.normalize('NFC') : undefined;
}

function unicodeText(code) {
  return code <= 0x10ffff ? String.fromCodePoint(code) : undefined; // Unicode ends at this number.
}
