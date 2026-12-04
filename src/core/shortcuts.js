import { webUrl } from './urls.js';

function shortcutSummary({ id, name, kind, origin, path, outcome }) {
  return { id, name, kind, ...(origin && { url: origin + path }), ...(outcome && { outcome }) };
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

async function runShortcut(item, { tabId, values, owner, signal }, { replay, check, get }) {
  if (item.kind === 'prompt') return { ...shortcutSummary(item), prompt: item.prompt };
  if (item.kind === 'check') {
    await check(item.id, { signal });
    return { ...shortcutSummary(item), outcome: get(item.id)?.outcome };
  }
  if (!tabId) throw new Error('Choose a shared tab to run the workflow.');
  return replay({ id: item.id, tabId, panel: owner, values, signal });
}

export function bindShortcuts(store, services) {
  const { state, ready, get, replaceItems } = store;
  const { remove } = services;
  return async function shortcut({ input, owner, signal }) {
    const { action, shortcutId, tabId, values } = input;
    await ready();
    if (action === 'list') return { shortcuts: state.items.map(shortcutSummary) };
    if (action === 'save' || action === 'edit')
      return replaceItems((items) => {
        const previous = get(shortcutId);
        if (action === 'edit' && !previous) throw new Error('The shortcut was removed.');
        const item = updateShortcut(previous, input, services);
        const updated = previous ? items.map((entry) => (entry === previous ? item : entry)) : [...items, item];
        return { items: updated, result: shortcutSummary(item) };
      });
    const item = get(shortcutId);
    if (!item) throw new Error('The shortcut was removed.');
    if (action === 'run') return runShortcut(item, { tabId, values, owner, signal }, { ...services, get });
    if (item.kind === 'prompt') {
      await replaceItems((items) => ({ items: items.filter((entry) => entry.id !== item.id), result: undefined }));
    } else await remove(item.id);
    return { deleted: true };
  };
}
