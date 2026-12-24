import { monthIn, monthOfDay, monthSerial } from './dates.js';

// Days of the previous month at the start of a grid fill at most one week.
const longestLead = 7;

// Presses that change the month. Enough for forty years, one month at a time.
const maxTurns = 480;

const readMs = 1000;

/** Chooses a day in an open calendar. Returns the reason when it cannot. */
export async function chooseDay(run, view, { date, names }) {
  const target = monthSerial(date);
  const unavailable = `The calendar does not go to ${date.iso}.`;
  const seen = new Set();
  let current = view;
  for (let turn = 0; turn < maxTurns; turn++) {
    const shown = nearestMonth(current, target, names);
    if (!shown) return 'The calendar does not show its month in a known way.';
    if (shown.serial === target) return pressDay(run, shown, date);
    if (seen.has(shown.serial)) return unavailable;
    seen.add(shown.serial);
    if (!(await turnCalendar(run, shown, { date, names })))
      return `The calendar has no control that leads to ${date.iso}.`;
    current = await nextMonth(run, { shown, target, names });
  }
  return unavailable;
}

function nearestMonth({ calendars }, target, names) {
  return calendars
    .map((calendar, position) => readMonth(calendar, position, names))
    .filter(({ serial }) => serial !== undefined)
    .sort((a, b) => Math.abs(target - a.serial) - Math.abs(target - b.serial))[0];
}

function readMonth(calendar, position, names) {
  const { days, dates, levels } = calendar;
  const { start, end } = monthRange(days);
  const own = days.slice(start, end);
  const serials = own.map(({ day }, index) => monthOfDay(dates[start + index], day, names));
  const headings = levels.map(({ text }) => monthIn(text, names, position));
  return { levels, own, serial: [...serials, ...headings].find((serial) => serial !== undefined) };
}

// A grid often starts and ends with days of the months around it.
function monthRange(days) {
  const isFirst = ({ day }) => day === 1;
  const first = days.findIndex(isFirst);
  // A calendar can leave out the days before today, so a late 1 belongs to the next month.
  const start = first > longestLead ? 0 : Math.max(first, 0);
  const end = days.findIndex((day, index) => index > start && isFirst(day));
  return { start, end: end === -1 ? days.length : end };
}

async function pressDay(run, { own }, { day, iso }) {
  const cell = own.find((item) => item.day === day);
  if (!cell || cell.disabled) return `The calendar does not offer ${iso}.`;
  await run('press', { index: cell.index });
  return undefined;
}

// Goes straight to the year and month where the calendar has fields for them. Otherwise turns one month.
async function turnCalendar(run, { levels, serial }, { date, names }) {
  const year = Math.floor(serial / 12); // Twelve months to a year.
  const fields = levels.find((level) => level.fields.length)?.fields ?? [];
  if (year !== date.year && (await setYear(run, fields, date.year))) return true;
  if (year === date.year && (await setMonth(run, fields, { month: date.month, names }))) return true;
  const control = directionControl(levels, monthSerial(date) > serial);
  if (control) await run('press', { index: control.index });
  return Boolean(control);
}

async function setYear(run, fields, year) {
  const text = String(year);
  // A number field holds the year itself, and a dropdown lists the years it offers.
  const field = fields.find(({ options, value }) => (options.length ? options.includes(text) : /^\d{4}$/.test(value)));
  if (field) await run('set', { index: field.index, text });
  return Boolean(field);
}

async function setMonth(run, fields, { month, names }) {
  for (const { index, options } of fields) {
    const text = options.find((option) => names.get(option.toLowerCase().replace('.', '')) === month);
    if (text === undefined) continue;
    await run('set', { index, text });
    return true;
  }
  return false;
}

// Names, symbols and class names that calendar libraries use for their arrows, from the clearest to the vaguest.
const directions = [
  { forward: /next|following|forward/i, back: /prev|earlier/i },
  { forward: /[›→>]/, back: /[‹←<]/ },
  { forward: /right/i, back: /left/i }, // Icon classes often name only the side.
];
// Arrows that turn a whole year or more.
const farPattern = /year|decade|double|super|[»«]/i;

function directionControl(levels, forward) {
  const rows = levels.map(({ controls }) => controls.filter(({ name }) => !farPattern.test(name)));
  for (const patterns of directions) {
    const pattern = forward ? patterns.forward : patterns.back;
    const named = rows.flat().find(({ name }) => pattern.test(name));
    if (named) return named;
  }
  // Without a known name, the arrows are the first and the last control of the heading.
  return rows.find((row) => row.length > 1)?.at(forward ? -1 : 0);
}

// The old month can stay visible during an animation, so read until another month shows.
async function nextMonth(run, { shown, target, names }) {
  let view;
  for (let reads = 0; reads < 5; reads++) {
    view = await run('read', { patience: readMs });
    const month = nearestMonth(view, target, names);
    if (month && month.serial !== shown.serial) break;
  }
  return view;
}
