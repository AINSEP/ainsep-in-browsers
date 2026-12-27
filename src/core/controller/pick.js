import { chooseDay } from './calendar.js';
import { dateParts, fieldDate, monthNames, showsDate } from './dates.js';
import { getShared } from './sessions.js';

// A popup that needs no data opens within this time, even in a background tab with its slow timers.
const openMs = 1500;
// A search often asks a server for its options.
const searchMs = 3000;
// Drawing the next part of a long list needs no request.
const drawMs = 600;
// Ends a list that keeps growing as it scrolls. It is enough parts for tens of thousands of options.
const maxScrolls = 5000;
// Options named in a failure, so the agent can choose again without a snapshot. This many still fit in one reply.
const maxNamed = 10_000;

/**
 * Finishes a selection in a scripted dropdown or calendar that the action has opened.
 * @returns the receipt fields for the action
 */
export async function pickFromControl(context, owner, { tabId, entry, args, signal }) {
  const { label, date } = args;
  const run = async (step, options) => {
    signal?.throwIfAborted();
    await getShared(context, owner, tabId);
    signal?.throwIfAborted();
    return page(step, options);
  };
  const page = (step, options) => {
    const operation = { ...options, kind: 'pick', step, origin: entry.origin, date: Boolean(date) };
    return context.browser.runInPage(tabId, entry.documentId, operation);
  };
  let picked = false;
  try {
    const receipt = await (date ? pickDate(run, dateParts(date)) : pickOption(run, label));
    picked = receipt.picked;
    return { dispatched: true, ...receipt.result };
  } catch (error) {
    if (error.name !== 'PageOperationError') throw error;
    return { dispatched: true, verified: false, observed: error.message };
  } finally {
    // The page may be gone, and the first error matters more.
    await page('end', { cancel: !picked }).catch(() => {});
  }
}

// The popup closes again, because nothing in it had to change.
const selected = { picked: false, result: { verified: true, observed: 'The option was already selected.' } };

const refused = (observed, extra) => ({ picked: false, result: { verified: false, observed, ...extra } });

async function pickOption(run, label) {
  const seen = new Map();
  const find = (view) => {
    for (const option of view.options) seen.set(option.label, option);
    return matchOption(view.options, label);
  };
  const search = { run, find, label, seen };
  const view = await openedView(run);
  const option =
    find(view) ?? (await typedOption(search)) ?? (await scrolledOption(search)) ?? (await openOption(search));
  if (!option) return refused(...missingOption(label, [...seen.keys()]));
  if (option.disabled) return refused(`The option “${option.label}” is disabled.`);
  if (option.selected) return selected;
  await run('press', { index: option.index });
  return optionReceipt(await run('check', { patience: openMs }), option.label);
}

function missingOption(label, names) {
  if (!names.length) return ['No list of options opened for this control.'];
  const options = names.slice(0, maxNamed);
  return [`No single option matches “${label}”.`, { options, ...(names.length > maxNamed && { moreOptions: true }) }];
}

// Reads what the press opened. Some controls open only from the keyboard.
async function openedView(run) {
  const view = await run('read', { patience: openMs });
  if (view.options.length || view.calendars.length || view.segments.length) return view;
  await run('key', { key: 'ArrowDown' });
  return run('read', { patience: drawMs });
}

const plain = (text) => text.normalize('NFKC').toLowerCase().trim();

function matchOption(options, label) {
  const wanted = plain(label);
  const rules = [
    (text) => text === label,
    (text) => plain(text) === wanted,
    // An option can show more than its name, such as a code or a count.
    (text) => plain(text).startsWith(`${wanted} `),
  ];
  for (const matches of rules) {
    const found = options.filter((option) => matches(option.label));
    if (found.length === 1) return found[0];
  }
  return undefined;
}

// Types the label into the search field, if there is one, and waits for its results.
async function typedOption({ run, find, label }) {
  const { typed } = await run('type', { text: label });
  if (!typed) return undefined;
  let option;
  for (let reads = 0; reads < 4 && !option; reads++) option = find(await run('read', { patience: searchMs })); // A page can show "Loading" first.
  return option;
}

// Reads a long list from its start, because some lists keep only their visible options in the page.
async function scrolledOption({ run, find, seen }) {
  // Without any option yet, the list may still be loading.
  let view = await run('read', { patience: seen.size ? 0 : searchMs });
  let option = find(view);
  for (let turn = 0; turn < maxScrolls && !option && view.options.length; turn++) {
    const { moved } = await run('scroll', { index: view.options[0].index, restart: turn === 0 });
    if (!moved && turn > 0) break;
    view = await run('read', { patience: moved ? drawMs : 0 });
    option = find(view);
  }
  return option;
}

// The list may have been open before the action. Its options then look like a part of the page.
async function openOption({ run, find, seen }) {
  if (seen.size) return undefined;
  return find(await run('read', { patience: 0, anywhere: true }));
}

function optionReceipt({ text, around, chosen, open }, label) {
  const shows = (value) => plain(value).includes(plain(label));
  const verified = chosen || (!open && (shows(text) || shows(around)));
  return {
    picked: true,
    result: {
      verified,
      observed: verified
        ? 'The requested option is selected.'
        : 'The option was pressed, but the control does not show it. Check the page.',
    },
  };
}

async function pickDate(run, date) {
  const view = await openedView(run);
  const names = monthNames(view.lang);
  const verification = { names, hint: view.hint };
  if (view.segments.length) return setSegments(run, view.segments, date);
  const shown = await openCalendar(run, view);
  const problem = shown.calendars.length ? await chooseDay(run, shown, { date, names }) : 'No calendar opened.';
  if (!problem) return dateReceipt(await run('check', { patience: openMs }), date, verification);
  const typed = view.writable && (await run('type', { text: fieldDate(date, view) })).typed;
  if (!typed) return refused(problem);
  const receipt = dateReceipt(await run('check', { patience: drawMs }), date, verification);
  return receipt.result.verified ? receipt : refused(`${problem} The field did not accept the typed date.`);
}

function openCalendar(run, view) {
  if (view.calendars.length || view.options.length) return view;
  return run('read', { patience: 0, anywhere: true });
}

function dateReceipt({ text, around, chosen, open }, date, verification) {
  const verified = chosen || [text, around].some((value) => showsDate(value, date, verification));
  const waiting = open ? ' The calendar is still open and may need its own button to confirm.' : '';
  const observed = verified
    ? 'The requested date is selected.'
    : 'The day was pressed, but the field does not show it.';
  return { picked: true, result: { verified, observed: observed + waiting } };
}

// Sets the year and month first, because they decide how many days the day part accepts.
async function setSegments(run, segments, { year, month, day }) {
  const parts = [
    [year, (max) => max > 99], // Hours, minutes and seconds end below 100.
    [month, (max) => max === 12], // Twelve months come before the hours in every order.
    [day, (max) => max >= 28 && max <= 31], // The length of a month.
  ];
  for (const [value, fits] of parts) {
    const segment = segments.find(({ max }) => fits(max));
    if (!segment) return refused('The date field has no separate year, month and day.');
    const { set } = await run('step', { index: segment.index, value });
    if (!set) return refused('The date field did not accept the date.');
  }
  return { picked: true, result: { verified: true, observed: 'The field holds the date.' } };
}
