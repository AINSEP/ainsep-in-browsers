import { webUrl } from './urls.js';
import { englishWorkflowOutcome } from './sidebar-check-copy.js';

// A filtered shortcut list is paged in the same small batches as other saved browser data.
const shortcutPageSize = 25;
const recordingActions = new Set(['record_start', 'record_save', 'record_discard', 'record_status']);

function checkSummary(item, state) {
  const { minutes = 0, due = false, phrase } = item;
  return { phrase, minutes, due, running: state.running.has(item.id), paused: state.paused };
}

function shortcutSummary(item, state) {
  const { id, name, kind, origin, path, outcome } = item;
  const summary = {
    id,
    name,
    kind,
    ...(origin && { url: origin + path }),
    ...(outcome && { outcome: englishWorkflowOutcome(outcome) }),
  };
  return kind === 'check' ? { ...summary, ...checkSummary(item, state) } : summary;
}

function shortcutDetails(item, state) {
  const summary = shortcutSummary(item, state);
  if (item.kind === 'prompt') return { ...summary, prompt: item.prompt };
  if (item.kind === 'recipe') return { ...summary, steps: item.steps };
  return summary;
}

function shortcutList(state, { offset, kind }) {
  if (offset === undefined && kind === undefined) {
    return { shortcuts: state.items.map((item) => shortcutSummary(item, state)) };
  }
  const start = offset ?? 0;
  const items = kind ? state.items.filter((item) => item.kind === kind) : state.items;
  const end = start + shortcutPageSize;
  return {
    shortcuts: items.slice(start, end).map((item) => shortcutSummary(item, state)),
    offset: start,
    ...(end < items.length && { nextOffset: end }),
  };
}

function recipeContent(recipe, localPath) {
  const url = webUrl(recipe.url);
  if (!url || url.search || url.hash) throw new Error('Use an HTTP(S) start page with no query or fragment.');
  const steps = recipe.steps.map((step) => ({ ...step, path: localPath(step.path) }));
  return { origin: url.origin, path: localPath(url.pathname), steps };
}

function nonemptyText(value, label) {
  if (!value.trim()) throw new Error(`Enter a ${label}.`);
  return value;
}

function shortcutContent(previous, { prompt, recipe }, localPath) {
  if (prompt !== undefined && (!previous || previous.kind === 'prompt'))
    return { prompt: nonemptyText(prompt, 'prompt') };
  if (recipe && (!previous || previous.kind === 'recipe')) return recipeContent(recipe, localPath);
  if (prompt || recipe) throw new Error('Keep the existing shortcut kind when editing.');
  return {};
}

function updateShortcut(previous, input, { newId, localPath }) {
  const { name, recipe } = input;
  const item = previous ?? { id: newId(), kind: recipe ? 'recipe' : 'prompt' };
  return {
    ...item,
    ...(name !== undefined && { name: nonemptyText(name.trim(), 'shortcut name') }),
    ...shortcutContent(previous, input, localPath),
  };
}

async function runShortcut(item, { input, owner, signal }, { replay, check, state, get }) {
  if (item.kind === 'prompt') return shortcutDetails(item, state);
  if (item.kind === 'check') {
    const result = await check(item.id, { signal });
    const summary = shortcutSummary(get(item.id) ?? item, state);
    delete summary.outcome;
    return Object.hasOwn(result, 'outcome')
      ? { ...summary, ...result, outcome: englishWorkflowOutcome(result.outcome) }
      : { ...summary, ...result };
  }
  const { tabId, values } = input;
  if (!tabId) throw new Error('Choose a shared tab to run the workflow.');
  return replay({ id: item.id, tabId, panel: owner, values, signal });
}

function saveShortcut({ get, replaceItems, state }, input, services) {
  const { action, shortcutId } = input;
  return replaceItems((items) => {
    const previous = get(shortcutId);
    if (action === 'edit' && !previous) throw new Error('The shortcut was removed.');
    // A renamed check must still fit the same name field as a newly created check.
    if (previous?.kind === 'check' && input.name?.trim().length > 80) throw new Error('Enter a check name.');
    const item = updateShortcut(previous, input, services);
    const updated = previous ? items.map((entry) => (entry === previous ? item : entry)) : [...items, item];
    return { items: updated, result: shortcutSummary(item, state) };
  });
}

async function manageSaved(store, { input, owner, signal }, services) {
  const { get, replaceItems, state } = store;
  const { action, shortcutId, minutes } = input;
  if (action === 'save' || action === 'edit') return saveShortcut(store, input, services);
  const item = get(shortcutId);
  if (!item) throw new Error('The shortcut was removed.');
  if (action === 'get') return shortcutDetails(item, state);
  if (action === 'schedule') {
    await services.schedules.schedule(shortcutId, minutes);
    return shortcutSummary(get(shortcutId), state);
  }
  if (action === 'run') return runShortcut(item, { input, owner, signal }, { ...services, state, get });
  if (item.kind === 'prompt') {
    await replaceItems((items) => ({ items: items.filter((entry) => entry.id !== item.id), result: undefined }));
  } else await services.remove(item.id);
  return { deleted: true };
}

export function bindShortcuts(store, services) {
  const { state, ready } = store;
  return async function shortcut(request) {
    const { input, owner } = request;
    const { action } = input;
    await ready();
    if (action === 'list') return shortcutList(state, input);
    if (recordingActions.has(action)) return services.recording.agentCommands(request);
    if (action === 'create_check') {
      const item = await services.createCheck({ ...input, panel: owner, own: true });
      return shortcutSummary(item, state);
    }
    if (action === 'resume_schedules') {
      await services.schedules.resume();
      return { paused: state.paused };
    }
    return manageSaved(store, request, services);
  };
}
