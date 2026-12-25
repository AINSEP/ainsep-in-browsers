import { sidebarLanguages } from './sidebar-language.js';

/** @typedef {{ appearance: 'system' | 'light' | 'dark', language: string, desktopAlerts: boolean }} SidebarSettings */

const keys = {
  appearance: 'ainsepAppearance',
  language: 'ainsepLanguage',
  desktopAlerts: 'ainsepDesktopAlerts',
};

const validators = {
  appearance: (value) => ['system', 'light', 'dark'].includes(value),
  language: (value, languages) => value === 'browser' || languages.some(({ tag }) => tag === value),
  desktopAlerts: (value) => typeof value === 'boolean',
};

/**
 * @param {{ local: import('./ports.js').StorageArea }} ports
 * @param {{ languages?: import('./sidebar-language.js').SidebarLanguage[] }} [options]
 */
export function createSidebarSettings({ local }, { languages = sidebarLanguages } = {}) {
  const valid = (name, value) => validators[name](value, languages);
  async function readStorage() {
    try {
      return (await local.get(Object.values(keys))) ?? {};
    } catch {
      return {};
    }
  }
  /** @returns {Promise<SidebarSettings>} */
  async function read() {
    const stored = await readStorage();
    return {
      appearance: valid('appearance', stored[keys.appearance]) ? stored[keys.appearance] : 'system',
      language: valid('language', stored[keys.language]) ? stored[keys.language] : 'browser',
      desktopAlerts: valid('desktopAlerts', stored[keys.desktopAlerts]) ? stored[keys.desktopAlerts] : true,
    };
  }
  /** @param {Partial<SidebarSettings>} updates */
  async function write(updates) {
    const entries = Object.entries(updates).map(([name, value]) => {
      if (!Object.hasOwn(keys, name) || !valid(name, value)) throw new RangeError('Invalid sidebar setting.');
      return [keys[name], value];
    });
    // Individual keys let two extension contexts update different preferences concurrently.
    await local.set(Object.fromEntries(entries));
  }
  function watch(listener) {
    return local.watch?.((changed) => {
      if (Object.values(keys).some((key) => Object.hasOwn(changed, key))) listener();
    });
  }
  return { read, write, watch };
}
