import { redactProjection, redactText } from '../core/network-details.js';

// Chrome reports a logged object as a reference. Read its properties so that the log shows JSON text, as the
// Firefox hook does. Runtime.getProperties only reads the object: it sends no script and runs no getters.

const maxDepth = 32; // Ends the walk through an object that refers to itself.
const maxObjects = 5000; // Each object costs one debugger round trip.
const maxItems = 100_000; // Chrome sends every item of an array in one reply.
const maxPendingCopies = 1000; // A page can log faster than Chrome replies.
const settleTimeoutMs = 5000; // An open dialog or a busy page holds the replies back.

function isCopied({ objectId, type, subtype, description }) {
  if (!objectId || type !== 'object') return false;
  // Chrome describes an array as "Array(3)", with its class name and length.
  if (subtype === 'array') return Number(/\((\d+)\)$/u.exec(description)?.[1]) <= maxItems;
  return subtype === undefined;
}

/** @param {{type: string, value?: unknown, unserializableValue?: string, description?: string}} argument */
function describe(argument) {
  if (Object.hasOwn(argument, 'value')) return argument.value;
  return argument.unserializableValue ?? argument.description ?? argument.type;
}

// JSON leaves these out of objects and writes null for them in arrays.
const omittedTypes = new Set(['undefined', 'function', 'symbol']);

// Skip getters, which have no value, and what JSON leaves out: hidden and symbol properties.
function isListed({ value, enumerable, symbol }) {
  return enumerable && value && !symbol;
}

function assemble(remote, entries) {
  if (remote.subtype === 'array') return entries.map(([, item]) => item);
  // A Response, for example, has only getters on its prototype. Its class name says more than {}.
  return entries.length || remote.description === 'Object' ? Object.fromEntries(entries) : describe(remote);
}

async function copyValue(send, remote, { depth, budget }) {
  if (omittedTypes.has(remote.type)) return undefined;
  if (depth === 0 || budget.objects === 0 || !isCopied(remote)) return describe(remote);
  budget.objects--;
  const { result } = await send('Runtime.getProperties', { objectId: remote.objectId, ownProperties: true });
  const entries = [];
  for (const property of result.filter(isListed)) {
    const copy = await copyValue(send, property.value, { depth: depth - 1, budget });
    entries.push([property.name, copy]);
  }
  return assemble(remote, entries);
}

async function copiedText(send, argument) {
  if (!isCopied(argument)) return display(describe(argument));
  try {
    const copy = await copyValue(send, argument, { depth: maxDepth, budget: { objects: maxObjects } });
    return display(copy);
  } catch {
    // The page navigated, the debugger detached or the object was released.
    return display(describe(argument));
  }
}

export function consoleText(args) {
  return args.map((argument) => display(describe(argument))).join(' ');
}

function display(value) {
  return value && typeof value === 'object' ? JSON.stringify(redactProjection(value)) : redactText(value);
}

// Replace the entry's text once Chrome has returned the logged objects. The copies set holds the unfinished work.
export function copyLoggedObjects({ copies, send }, args, setText) {
  if (copies.size >= maxPendingCopies || !args.some(isCopied)) return;
  const copy = Promise.all(args.map((argument) => copiedText(send, argument))).then((texts) => {
    copies.delete(copy);
    setText(texts.join(' '));
  });
  copies.add(copy);
  return copy;
}

export async function settleCopies(copies) {
  let timeout;
  const expired = new Promise((resolve) => {
    timeout = setTimeout(resolve, settleTimeoutMs);
  });
  await Promise.race([Promise.all(copies), expired]);
  clearTimeout(timeout);
}
