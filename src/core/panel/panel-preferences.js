import { matchSidebarLanguage, sidebarLanguages } from '../sidebar-language.js';
import { createSidebarSettings } from '../sidebar-settings.js';
import { applyPanelLanguage, loadPanelLanguage, setPanelText, t } from './panel-copy.js';
import { setIcon } from './panel-icons.js';

function renderAlerts(button, status, enabled) {
  button.closest('.desktop-alerts').dataset.enabled = String(enabled);
  setIcon(status.parentElement, enabled ? 'bellring' : 'belloff');
  setIcon(button, enabled ? 'belloff' : 'bellring');
  setPanelText(status, enabled ? 'alertsOn' : 'alertsOff');
  setPanelText(
    button.closest('.desktop-alerts').querySelector('.alerts-copy > .secondary'),
    enabled ? 'desktopAlertsDescription' : 'desktopAlertsOffDescription',
  );
  setPanelText(button, enabled ? 'turnOffAlerts' : 'enableAlerts');
  const accessibleName = enabled ? 'turnOffDesktopAlerts' : 'enableAlerts';
  button.dataset.copyLabel = accessibleName;
  button.setAttribute('aria-label', t(accessibleName));
  button.classList.toggle('primary', !enabled);
}

function preferenceControls(window, languages) {
  const { document } = window;
  const appearance = [...document.querySelectorAll('input[name="appearance"]')].map(
    (input) => /** @type {HTMLInputElement} */ (input),
  );
  const language = /** @type {HTMLSelectElement} */ (document.getElementById('sidebar-language'));
  for (const { tag, name } of languages) language.append(new window.Option(name, tag));
  return {
    appearance,
    language,
    languageError: document.getElementById('sidebar-language-error'),
    alerts: document.getElementById('alert-toggle'),
    status: document.getElementById('desktop-alerts-status'),
  };
}

function bindPreferenceControls({ appearance, language, alerts }, write, alertsEnabled) {
  alerts.onclick = () => write({ desktopAlerts: !alertsEnabled() });
  for (const control of appearance) {
    control.onchange = () => write({ appearance: control.value });
  }
  language.onchange = () => write({ language: language.value });
}

/** @param {import('../ports.js').StorageArea} local */
export function bindPanelPreferences(
  window,
  local,
  { languages = sidebarLanguages, requestCatalogue, changed, failed },
) {
  const { document, navigator } = window;
  const service = createSidebarSettings({ local }, { languages });
  const controls = preferenceControls(window, languages);
  const { appearance, language, languageError, alerts, status } = controls;
  let revision = 0;
  let activeLanguage = 'en';
  let visiblePreference = language.value;
  let enabled = true;

  async function refresh() {
    const generation = ++revision;
    const next = await service.read();
    if (generation !== revision) return;
    document.documentElement.dataset.appearance = next.appearance;
    const locale = next.language === 'browser' ? navigator.language : next.language;
    const selected = matchSidebarLanguage(locale, languages);
    const switching = selected.tag !== activeLanguage;
    const translator = switching && (await loadPanelLanguage(selected, requestCatalogue).catch(() => undefined));
    if (generation !== revision) return;
    if (translator) {
      applyPanelLanguage(document, selected, translator);
      activeLanguage = selected.tag;
    }
    languageError.hidden = !switching || Boolean(translator);
    if (languageError.hidden) visiblePreference = next.language;
    delete document.documentElement.dataset.preferencesLoading;
    for (const control of appearance) control.checked = control.value === next.appearance;
    // A failed selection must be selectable again, including Match browser at startup.
    language.value = !languageError.hidden && next.language === visiblePreference ? '' : visiblePreference;
    enabled = next.desktopAlerts;
    renderAlerts(alerts, status, enabled);
    changed(enabled);
  }

  async function write(update) {
    try {
      await service.write(update);
    } catch {
      failed('settingsWriteFailed');
    }
    await refresh();
  }

  bindPreferenceControls(controls, write, () => enabled);
  service.watch(() => void refresh());
  window.addEventListener('languagechange', () => void refresh());
  void refresh();
  return { enableAlerts: () => write({ desktopAlerts: true }) };
}
