import english from '../locales/en.json' with { type: 'json' };
import { createSidebarTranslator, readSidebarCatalogue, sidebarLanguages } from '../sidebar-language.js';

const attributes = { label: 'aria-label', placeholder: 'placeholder', title: 'title', alt: 'alt' };
const selector = ['[data-copy]', ...Object.keys(attributes).map((name) => `[data-copy-${name}]`)].join(', ');
const values = new WeakMap();
const initial = createSidebarTranslator('en', english);
let translator = initial;
let languageTag = 'en';

export const t = (key, fields) => translator.text(key, fields);
export const panelLanguage = () => languageTag;
export const formatTime = (date) => translator.time(date);
export const formatList = (items) => translator.list(items);

function translateNode(node) {
  const key = node.getAttribute('data-copy');
  if (key) {
    const text = t(key, values.get(node));
    if (node.textContent !== text) node.textContent = text;
  }
  for (const [name, attribute] of Object.entries(attributes)) {
    const key = node.getAttribute(`data-copy-${name}`);
    if (key) node.setAttribute(attribute, t(key));
  }
}

export function applyPanelLanguage(document, language, next) {
  translator = next;
  languageTag = language.tag;
  document.documentElement.lang = language.tag;
  document.documentElement.dir = language.dir;
  for (const node of document.querySelectorAll(selector)) translateNode(node);
  for (const template of document.querySelectorAll('template')) {
    for (const node of template.content.querySelectorAll(selector)) translateNode(node);
  }
}

export function resetPanelLanguage(document) {
  applyPanelLanguage(document, sidebarLanguages[0], initial);
}

export async function loadPanelLanguage({ tag }, request) {
  if (tag === 'en') return initial;
  return createSidebarTranslator(tag, await readSidebarCatalogue(tag, request), english);
}

/** Set a translatable label without replacing a button's icon or a field's input. */
export function setPanelText(node, key, fields) {
  const label = node.querySelector('[data-copy-part]') ?? node;
  label.setAttribute('data-copy', key);
  values.set(label, fields);
  translateNode(label);
}

/** Remove a generated label before displaying external content verbatim. */
export function setPanelRaw(node, text) {
  node.removeAttribute('data-copy');
  if (node.textContent !== text) node.textContent = text;
}
