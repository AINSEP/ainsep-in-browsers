import english from './locales/en.json' with { type: 'json' };

/** @typedef {Record<string, string | Record<string, string>>} Catalogue */
/** @typedef {{ tag: string, name: string, dir: 'ltr' | 'rtl', load: () => Promise<Catalogue> }} SidebarLanguage */
/** @typedef {Record<string, string | number>} MessageValues */

/** @type {SidebarLanguage[]} */
export const sidebarLanguages = [{ tag: 'en', name: 'English', dir: 'ltr', load: async () => english }];

function browserLocale(tag) {
  try {
    return new Intl.Locale(tag);
  } catch {
    return new Intl.Locale('en');
  }
}

export function matchSidebarLanguage(tag, languages = sidebarLanguages) {
  const locale = browserLocale(tag);
  const script = locale.maximize().script;
  const candidates = [locale.baseName, [locale.language, script].join('-'), locale.language];
  for (const candidate of candidates) {
    const match = languages.find((language) => language.tag === candidate);
    if (match) return match;
  }
  return languages.find((language) => language.tag.split('-')[0] === locale.language) ?? languages[0];
}

/** @param {string | Record<string, string>} entry @param {MessageValues} values */
function templateFor(entry, values, plurals) {
  if (typeof entry === 'string') return entry;
  return entry[plurals.select(Number(values.count))] ?? entry.other;
}

/** @param {string} tag @param {Catalogue} [catalogue] */
export function createSidebarTranslator(tag, catalogue = english) {
  const plurals = new Intl.PluralRules(tag);
  const numbers = new Intl.NumberFormat(tag);
  const times = new Intl.DateTimeFormat(tag, { timeStyle: 'medium' });
  const lists = new Intl.ListFormat(tag);
  const fallback = new Intl.PluralRules('en');
  const base = /** @type {Catalogue} */ (english);
  /** @param {string} key @param {MessageValues} [values] */
  function text(key, values = {}) {
    const template = Object.hasOwn(catalogue, key)
      ? templateFor(catalogue[key], values, plurals)
      : templateFor(base[key] ?? key, values, fallback);
    // Brace-delimited identifiers give translators control of the operand order.
    return template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (placeholder, name) => {
      if (!Object.hasOwn(values, name)) return placeholder;
      const value = values[name];
      return typeof value === 'number' ? numbers.format(value) : value;
    });
  }
  return {
    text,
    number: (value) => numbers.format(value),
    time: (date) => times.format(date),
    list: (items) => lists.format(items),
  };
}

export async function loadSidebarTranslator(language) {
  try {
    return createSidebarTranslator(language.tag, await language.load());
  } catch {
    return createSidebarTranslator(language.tag);
  }
}
