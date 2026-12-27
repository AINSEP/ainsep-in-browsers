// The tool inputs a replay passes back. Typed text and file contents are not saved: the person gives them at replay.
const replayedInputs = [
  'key',
  'native',
  'shift',
  'checked',
  'labels',
  'date',
  'append',
  'format',
  'enter',
  'drop',
  'chooser',
];

function replayInput(args) {
  const names = replayedInputs.filter((name) => args[name] !== undefined);
  return names.length ? { input: Object.fromEntries(names.map((name) => [name, args[name]])) } : {};
}

/** Adds a delivered action to the recording in progress. */
export function recordStep({ onOperation }, { tabId, action, entry, target, url, args, result }) {
  if (result.dispatched !== true) return;
  onOperation({
    tabId,
    origin: url.origin,
    action,
    path: `${url.pathname}${url.search}${url.hash}`,
    role: target.role,
    label: target.label,
    option: args.label,
    // A replay looks for this target inside the page's frames.
    ...(entry.frameId > 0 && { framed: true }),
    ...replayInput(args),
  });
}
