/** @typedef {{year: number, month: number, day: number, iso: string}} PickedDate */

/** @returns {PickedDate} */
export function dateParts(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day, iso };
}

// Counts months from year 0, so that the distance between two months is a subtraction.
export const monthSerial = ({ year, month }) => year * 12 + month - 1; // Twelve months to a year.

// A number with the East Asian sign for a month, a plain number, or a word.
const tokenPattern = /\d+[\u6708\uC6D4]|\d+|\p{L}[\p{L}\p{M}]*/gu;

function tokens(text) {
  return text.toLowerCase().match(tokenPattern) ?? [];
}

// Four digits that can be a year in a calendar. This leaves out prices and most times.
const yearPattern = /^(?:19|20|21)\d\d$/;

/** Maps the month names of a page's language, and the English ones, to the numbers 1 to 12. */
export function monthNames(language) {
  const names = new Map();
  for (const locale of ['en', knownLocale(language)]) {
    for (const style of /** @type {const} */ (['long', 'short'])) addMonthNames(names, locale, style);
  }
  return names;
}

function addMonthNames(names, locale, month) {
  const alone = new Intl.DateTimeFormat(locale, { month, timeZone: 'UTC' });
  // Some languages use another form of the name next to a day.
  const beside = new Intl.DateTimeFormat(locale, { month, day: 'numeric', timeZone: 'UTC' });
  for (let number = 1; number <= 12; number++) {
    const date = Date.UTC(2026, number - 1, 1); // Month names are the same in every year.
    const inDate = beside.formatToParts(date).find(({ type }) => type === 'month').value;
    for (const [name] of [tokens(alone.format(date)), tokens(inDate)]) {
      // A bare number could also be a day.
      if (/\D/.test(name)) names.set(name, number);
    }
  }
}

function knownLocale(language) {
  try {
    return new Intl.Locale(language).toString();
  } catch {
    return 'en'; // Pages often leave the language out or misspell it.
  }
}

/**
 * Finds a year and month in text such as "August 2026". With several of them, `position` picks one.
 * @returns {number | undefined} a month serial
 */
export function monthIn(text, names, position = 0) {
  const words = tokens(text);
  const years = words.filter((word) => yearPattern.test(word));
  const months = words.filter((word) => names.has(word));
  if (!years.length || !months.length) return undefined;
  const year = Number(years[position] ?? years[0]);
  return monthSerial({ year, month: names.get(months[position] ?? months[0]) });
}

// Reads a date such as 2026-08-12 from an attribute.
const isoPattern = /\b(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/;

/** Finds the month in the attributes of a day, which must name the same day of the month. */
export function monthOfDay(text, day, names) {
  const found = isoPattern.exec(text);
  if (!found) return monthIn(text, names);
  const [year, month, named] = found.slice(1).map(Number);
  return named === day ? monthSerial({ year, month }) : undefined;
}

/** Reports whether a text shows the date in any common order. */
export function showsDate(text, { year, month, day }, names) {
  const words = tokens(text);
  const named = words.some((word) => names.get(word) === month);
  const numbers = words.map(Number);
  const rest = numbers.filter((_, index) => index !== numbers.indexOf(day));
  if (!numbers.includes(day) || (!named && !rest.includes(month))) return false;
  if (rest.includes(year) || rest.includes(year % 100)) return true; // Short dates show two digits of the year.
  return named && !words.some((word) => yearPattern.test(word));
}

/** Writes the date the way a text field asks for it, or in the page's language. */
export function fieldDate({ year, month, day, iso }, { hint, text, lang }) {
  if (/^\d{4}-\d/.test(text)) return iso; // The field already holds a year-first date.
  const runs = hint.match(/\p{L}+/gu) ?? [];
  const kinds = runs.map(hintKind);
  // Only a hint with one year, one month and one day is a date pattern.
  if (runs.length === 3 && new Set(kinds).size === 3) {
    const values = { year, month, day };
    let index = 0;
    // Replace only the letters, so the field gets its own separators.
    return hint.trim().replace(/\p{L}+/gu, (run) => shorten(values[kinds[index++]], run.length));
  }
  const options = /** @type {Intl.DateTimeFormatOptions} */ ({ year: 'numeric', month: '2-digit', day: '2-digit' });
  const locale = lang ? knownLocale(lang) : 'en-US';
  return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(Date.UTC(year, month - 1, day)); // Date months start at 0.
}

// Hints are translated, as in "TT.MM.JJJJ" or "jj/mm/aaaa". The year is the long part, and most languages use M for the month.
function hintKind(run) {
  if (run.length === 4 || /^y/i.test(run)) return 'year';
  return /^[mм]/i.test(run) ? 'month' : 'day'; // The second letter is Cyrillic.
}

function shorten(value, length) {
  return String(value).padStart(length, '0').slice(-Math.max(length, 2)); // A single letter still shows two digits.
}
