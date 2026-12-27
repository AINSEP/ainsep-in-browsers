// The API keys pane: the saved entries and the one form that adds or edits them.
import { providerEfforts } from '../../protocol/efforts.js';
import { providerDefaults, providerUrl } from '../providers.js';
import { permissionOrigin } from '../urls.js';
import { panelLanguage, setPanelText, t } from './panel-copy.js';

const fields = ['name', 'provider', 'endpoint', 'model', 'effort'];
const formField = (field) => (field === 'name' ? 'key-name' : field);
const effortCopy = {
  none: 'effortNone',
  minimal: 'effortMinimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'effortXhigh',
  max: 'effortMax',
};

function syncEfforts($) {
  const levels = providerEfforts[$('provider').value];
  for (const option of $('effort').options) {
    option.hidden = option.disabled = Boolean(option.value) && !levels.includes(option.value);
  }
  if (!levels.includes($('effort').value)) $('effort').value = '';
}

function syncProviderFields($) {
  const compatible = $('provider').value === 'openai';
  $('endpoint-label').hidden = !compatible;
  $('endpoint').required = compatible;
  syncEfforts($);
}

function fillForm($, entry) {
  const values = { provider: 'openai', ...entry };
  values.endpoint ||= providerDefaults.openai;
  for (const field of fields) $(formField(field)).value = values[field] ?? '';
  // A saved key value is never sent back to the panel, so the field always starts empty.
  $('key').value = '';
  syncProviderFields($);
}

function readForm($) {
  const value = (field) => $(formField(field)).value.trim();
  const entry = Object.fromEntries([...fields, 'key'].map((field) => [field, value(field)]));
  if (!entry.effort) delete entry.effort;
  return entry;
}

function storageNote({ storage, ready }) {
  if (storage === 'none') return 'keyNotNeeded';
  if (storage === 'keychain') return ready ? 'keyInKeychain' : 'keyNeedsCompanion';
  return ready ? 'storedForThisBrowserSession' : 'keyNeedsEntry';
}

function entryDetail($, { provider, model, effort }) {
  const name = [...$('provider').options].find(({ value }) => value === provider)?.textContent;
  const level = t(effortCopy[effort] ?? 'modelDefaultEffort');
  return t('modelLabel', { provider: name, model, effort: level });
}

function textNode(document, tag, { text, className = '' }) {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function entryHeader(document, entry, isDefault) {
  const header = document.createElement('header');
  header.append(textNode(document, 'h3', { text: entry.name }));
  if (isDefault) header.append(textNode(document, 'span', { text: t('default'), className: 'pill' }));
  return header;
}

function entryActions(pane, entry, isDefault) {
  const actions = pane.document.createElement('div');
  actions.className = 'actions';
  const action = (name, handler, options) => {
    const control = pane.button(t(name), handler, options);
    control.dataset.focusControl = name;
    actions.append(control);
  };
  if (!isDefault) action('makeDefault', () => pane.change('key-default', entry), { icon: 'check' });
  action('edit', () => pane.open(entry), { icon: 'edit' });
  action('delete', () => pane.remove(entry), { className: 'quiet danger', icon: 'trash' });
  return actions;
}

function entryCard(pane, entry, defaultId) {
  const { $, document } = pane;
  const card = document.createElement('li');
  card.className = 'settings saved-key';
  card.dataset.keyId = entry.id;
  const isDefault = entry.id === defaultId;
  card.append(
    entryHeader(document, entry, isDefault),
    textNode(document, 'p', { text: entryDetail($, entry), className: 'secondary' }),
    textNode(document, 'p', { text: t(storageNote(entry)), className: 'secondary' }),
    entryActions(pane, entry, isDefault),
  );
  return card;
}

function renderList(pane) {
  const { entries, defaultId } = pane.keys;
  // Rebuild only on a change, so polling does not take focus from a card's buttons.
  const drawn = JSON.stringify([panelLanguage(), entries, defaultId]);
  if (drawn === pane.drawn) return;
  pane.drawn = drawn;
  pane.$('key-list').replaceChildren(...entries.map((entry) => entryCard(pane, entry, defaultId)));
}

function renderForm(pane) {
  const { $, editing, keys } = pane;
  const saved = keys.entries.find(({ id }) => id === editing);
  if (editing && !saved) pane.editing = undefined;
  $('model-settings').hidden = !(pane.adding || pane.editing || !keys.entries.length);
  $('cancel-key').hidden = !keys.entries.length;
  $('keys-session-note').hidden = keys.persistent;
  setPanelText($('key-form-title'), pane.editing ? 'editKey' : 'addKey');
  setPanelText($('api-key-help'), keys.persistent ? 'keyHelpKeychain' : 'storedForThisBrowserSession');
  const keep = saved && saved.storage !== 'none';
  $('key').placeholder = keep ? t('keyKeepHint') : '';
}

function render(pane) {
  renderList(pane);
  renderForm(pane);
}

function openForm(pane, entry) {
  pane.notice();
  pane.editing = entry?.id;
  pane.adding = !entry;
  fillForm(pane.$, entry);
  render(pane);
  pane.$('key-name').focus();
}

function closeForm(pane) {
  pane.editing = undefined;
  pane.adding = false;
  fillForm(pane.$);
  render(pane);
}

async function change(pane, type, { id }) {
  pane.notice();
  try {
    await pane.send(type, { keyId: id });
    pane.refresh();
  } catch (error) {
    pane.notice(error);
  }
}

function remove(pane, entry) {
  if (pane.confirm(t('deleteKeyConfirm', { name: entry.name }))) return change(pane, 'key-delete', entry);
}

async function save(pane, event) {
  event.preventDefault();
  pane.notice();
  const next = readForm(pane.$);
  try {
    const url = providerUrl(next.provider, next.endpoint, next.model);
    // The browser only shows the permission prompt while the submit gesture is still current.
    const granted = await pane.permissions.request({ origins: [permissionOrigin(url)] });
    if (!granted) throw new Error('modelPermissionDenied');
    const { keyId } = await pane.send('key-save', { ...next, ...(pane.editing && { keyId: pane.editing }) });
    closeForm(pane);
    pane.saved(keyId);
    pane.refresh();
  } catch (error) {
    pane.notice(error);
  }
}

function bindForm(pane) {
  const { $ } = pane;
  fillForm($);
  $('provider').addEventListener('change', () => syncProviderFields($));
  $('model-form').addEventListener('submit', (event) => save(pane, event));
  $('add-key').addEventListener('click', () => openForm(pane));
  $('cancel-key').addEventListener('click', () => closeForm(pane));
}

/**
 * @typedef {object} KeysPaneControls
 * @property {(id: string) => HTMLElement & {value: string, required: boolean, placeholder: string}} $
 * @property {Document} document
 * @property {{request: (scope: {origins: string[]}) => Promise<boolean>}} permissions
 * @property {(type: string, fields: object) => Promise<any>} send
 * @property {(error?: string | Error) => void} notice
 * @property {(message: string) => boolean} confirm
 * @property {(label: string, handler: () => void, options?: {className?: string, icon?: string}) => HTMLElement} button
 * @property {() => void} refresh
 * @property {(keyId: string) => void} saved
 *
 * @param {KeysPaneControls} controls
 */
export function bindKeysPane(controls) {
  const pane = {
    ...controls,
    keys: { persistent: true, defaultId: undefined, entries: [] },
    editing: undefined,
    adding: false,
    drawn: '',
    open: (entry) => openForm(pane, entry),
    change: (type, entry) => change(pane, type, entry),
    remove: (entry) => remove(pane, entry),
  };
  bindForm(pane);
  return {
    render(keys) {
      pane.keys = keys;
      render(pane);
    },
  };
}
