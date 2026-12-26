/** @typedef {Record<string, string | Record<string, string>>} Catalogue */
/** @typedef {{ tag: string, name: string, dir: 'ltr' | 'rtl' }} SidebarLanguage */
/** @typedef {Record<string, string | number>} MessageValues */

/** @type {SidebarLanguage[]} */
export const sidebarLanguages = [
  { tag: 'en', name: 'English', dir: 'ltr' },
  { tag: 'es', name: 'Español', dir: 'ltr' },
  { tag: 'pt-BR', name: 'Português (Brasil)', dir: 'ltr' },
  { tag: 'fr', name: 'Français', dir: 'ltr' },
  { tag: 'de', name: 'Deutsch', dir: 'ltr' },
  { tag: 'ja', name: '日本語', dir: 'ltr' },
  { tag: 'ko', name: '한국어', dir: 'ltr' },
  { tag: 'zh-Hans', name: '简体中文', dir: 'ltr' },
  { tag: 'zh-Hant', name: '繁體中文', dir: 'ltr' },
  { tag: 'vi', name: 'Tiếng Việt', dir: 'ltr' },
  { tag: 'th', name: 'ไทย', dir: 'ltr' },
  { tag: 'hi', name: 'हिन्दी', dir: 'ltr' },
  { tag: 'sw', name: 'Kiswahili', dir: 'ltr' },
];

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

/** @param {string} tag @param {Catalogue} catalogue @param {Catalogue} [english] */
export function createSidebarTranslator(tag, catalogue, english = catalogue) {
  const plurals = new Intl.PluralRules(tag);
  const numbers = new Intl.NumberFormat(tag);
  const times = new Intl.DateTimeFormat(tag, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const lists = new Intl.ListFormat(tag);
  const fallback = new Intl.PluralRules('en');
  /** @param {string} key @param {MessageValues} [values] */
  function text(key, values = {}) {
    const template = Object.hasOwn(catalogue, key)
      ? templateFor(catalogue[key], values, plurals)
      : templateFor(english[key] ?? key, values, fallback);
    // Brace-delimited identifiers give translators control of the operand order.
    return template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (placeholder, name) => {
      if (!Object.hasOwn(values, name)) return placeholder;
      const value = values[name];
      return typeof value === 'number' ? numbers.format(value) : value;
    });
  }
  return {
    text,
    time: (date) => times.format(date),
    list: (items) => lists.format(items),
  };
}

/**
 * Fetch the catalogue from the extension package. Chrome service workers support
 * this path even though they cannot dynamically import translation modules.
 * @param {string} tag
 * @param {typeof fetch} [request]
 * @returns {Promise<Catalogue>}
 */
export async function readSidebarCatalogue(tag, request = fetch) {
  const response = await request(new URL(`./locales/${tag}.json`, import.meta.url));
  if (!response.ok) throw new Error('Could not load the sidebar catalogue.');
  return response.json();
}

/**
 * Chrome can lose a worker that statically imports JSON after a browser restart.
 * Load English and other catalogues through package URLs in workers. The panel
 * can reuse the English catalogue it already has for its initial paint.
 * @param {SidebarLanguage} language
 * @param {{ request?: typeof fetch, english?: Catalogue }} [options]
 */
export async function loadSidebarTranslator(language, options = {}) {
  const { request, english = await readSidebarCatalogue('en', request) } = options;
  const { tag } = language;
  if (tag === 'en') return createSidebarTranslator(tag, english);
  try {
    return createSidebarTranslator(tag, await readSidebarCatalogue(tag, request), english);
  } catch {
    return createSidebarTranslator(tag, {}, english);
  }
}
