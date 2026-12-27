import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { bridgeVersion } from '../protocol/tools.js';
import { stopAgent, stopAgents } from './agent-stop.js';
import { withBrowserDeadline } from './browser-deadline.js';
import { saveCompanionProfile } from './native-profile.js';
import { createSidebarSettings } from './sidebar-settings.js';
import { webUrl } from './urls.js';

const unavailable = 'unavailable';
const agentPrefix = 'agent:';
const sidebarTabKey = 'ainsepSidebarTab';
const mainTabs = ['agents', 'chat'];
const defaultMainTab = mainTabs[0];
const alertEnablePath = 'Settings > Desktop alerts > Enable alerts';
const deniedAlertNext =
  "Allow notifications for this extension in the browser's and the computer's notification settings.";

function toAgentId(owner) {
  return typeof owner === 'string' && owner.startsWith(agentPrefix) ? owner.slice(agentPrefix.length) : owner;
}

function toOwner(agentId) {
  return `${agentPrefix}${agentId}`;
}

function readSync(read) {
  try {
    return read();
  } catch {
    return unavailable;
  }
}

async function settle(read, message, deadline) {
  try {
    return await deadline(Promise.resolve().then(read), message);
  } catch {
    return unavailable;
  }
}

async function readCompanionProfile(native, deadline) {
  const value = await settle(() => native.profile(), 'Companion profile did not respond.', deadline);
  return typeof value === 'string' ? value : unavailable;
}

async function readMainTab(local, deadline) {
  const stored = await settle(() => local.get(sidebarTabKey), 'Sidebar tab storage did not respond.', deadline);
  if (stored === unavailable) return unavailable;
  const value = stored?.[sidebarTabKey];
  return mainTabs.includes(value) ? value : defaultMainTab;
}

async function readSidebarPreferences(local, deadline) {
  let failed = false;
  const tracked = {
    ...local,
    async get(keys) {
      try {
        return await deadline(local.get(keys), 'Sidebar settings storage did not respond.');
      } catch (error) {
        failed = true;
        throw error;
      }
    },
  };
  const settings = await createSidebarSettings({ local: tracked }).read();
  if (failed) return { language: unavailable, appearance: unavailable, desktopAlerts: unavailable };
  return settings;
}

async function readAlertPermission(notifications, deadline) {
  if (!notifications?.permission) return unavailable;
  const level = await settle(() => notifications.permission(), 'Alert permissions did not respond.', deadline);
  return level === 'granted' || level === 'denied' ? level : unavailable;
}

async function readActiveTab(browser, windowId, deadline) {
  const tab = await settle(() => browser.activeTab(windowId), 'Active tab did not respond.', deadline);
  if (tab === unavailable) return { raw: undefined, unavailable: true, hasSiteAccess: unavailable };
  const url = webUrl(tab?.url);
  if (!url) return { raw: tab, unavailable: false, hasSiteAccess: false };
  const hasSiteAccess = await settle(() => browser.hasAccess(url), 'Site permissions did not respond.', deadline);
  return { raw: tab, unavailable: false, hasSiteAccess };
}

function formatActiveTab(active, owner, probe) {
  if (probe.unavailable) return unavailable;
  if (!active) return null;
  return {
    tabId: active.id,
    origin: active.origin,
    shared: active.owner === owner,
    hasSiteAccess: probe.hasSiteAccess,
  };
}

function formatAgents(agents, owner) {
  return agents.map(({ id, label, acting, following, tabs }) => ({
    agentId: toAgentId(id),
    label,
    acting: Boolean(acting),
    following: Boolean(following),
    self: id === owner,
    tabIds: tabs.map(({ tabId }) => tabId),
  }));
}

// Chat opens once a saved key can be used. Each entry reports its model and effort, never the key or endpoint.
async function readModels(services, { owner, deadline }) {
  const keys = await settle(() => services.modelKeys.list(), 'Saved keys did not respond.', deadline);
  if (keys === unavailable) return { chatAvailable: unavailable, models: unavailable };
  const current = services.tasks?.keyId(owner) ?? keys.defaultId;
  return {
    chatAvailable: keys.entries.some(({ ready }) => ready),
    models: keys.entries.map(({ id, provider, model, effort = 'default' }) => ({
      keyId: id,
      provider,
      model,
      effort,
      current: id === current,
    })),
  };
}

async function readWorkflows(workflows, deadline) {
  const state = await settle(() => workflows.state(), 'Workflow storage did not respond.', deadline);
  if (state === unavailable || !state) return unavailable;
  const checks = state.items.filter(({ kind }) => kind === 'check').length;
  return {
    schedulesPaused: Boolean(state.paused),
    checks,
    running: state.running.length,
    recording: state.recording ?? null,
  };
}

function readVisualRecording(visual) {
  if (!visual) return { available: false, active: false };
  const active = Boolean(visual.active());
  const detail = active ? visual.status?.() : undefined;
  return {
    available: true,
    active,
    ...(detail && {
      followNavigation: detail.followNavigation,
      pointerOverlay: detail.pointerOverlay,
    }),
  };
}

function writeSidebarSetting(local, updates, deadline) {
  return deadline(createSidebarSettings({ local }).write(updates), 'Sidebar settings storage did not respond.');
}

async function getSettings(services, { input, owner, deadline }) {
  const { local } = services.storage;
  const [activeProbe, profile, mainTab, prefs, permission, workflows, models] = await Promise.all([
    readActiveTab(services.browser, input.windowId, deadline),
    readCompanionProfile(services.native, deadline),
    readMainTab(local, deadline),
    readSidebarPreferences(local, deadline),
    readAlertPermission(services.notifications, deadline),
    readWorkflows(services.workflows, deadline),
    readModels(services, { owner, deadline }),
  ]);
  const state = services.controller.stateFor(owner, activeProbe.raw);
  return {
    action: 'get',
    browser: services.label,
    version: readSync(() => services.ui.version()),
    bridgeVersion,
    companion: {
      enabled: services.native.enabled,
      status: services.native.status,
      profile,
      // The default profile is the empty string, so only absence means that no change failed.
      ...(services.native.profileFailure !== undefined && { failedProfile: services.native.profileFailure }),
    },
    sidebar: { mainTab, ...models, language: prefs.language, appearance: prefs.appearance },
    alerts: { enabled: prefs.desktopAlerts, permission, enableAt: alertEnablePath },
    session: { agentId: toAgentId(owner), taskPaused: Boolean(state.taskPaused) },
    activeTab: formatActiveTab(state.active, owner, activeProbe),
    agents: formatAgents(state.agents, owner),
    workflows,
    visualRecording: readVisualRecording(services.visual),
    handoffs: state.handoffs.length,
    paused: Boolean(state.paused),
  };
}

async function setProfile(services, { input, afterReply }) {
  const result = await saveCompanionProfile(services, input.profile, { afterReply });
  const label = result.profile || 'default';
  return {
    action: 'set_profile',
    ...result,
    ...(result.reconnecting && {
      next: `Discover connected browsers, then select the ${label} profile.`,
    }),
  };
}

async function setMainTab(services, { input, deadline }) {
  await deadline(
    services.storage.local.set({ [sidebarTabKey]: input.mainTab }),
    'Sidebar tab storage did not respond.',
  );
  return { action: 'set_main_tab', mainTab: input.mainTab, saved: true };
}

async function setLanguage(services, { input, deadline }) {
  await writeSidebarSetting(services.storage.local, { language: input.language }, deadline);
  return { action: 'set_language', language: input.language, saved: true };
}

async function setAppearance(services, { input, deadline }) {
  await writeSidebarSetting(services.storage.local, { appearance: input.appearance }, deadline);
  return { action: 'set_appearance', appearance: input.appearance, saved: true };
}

async function setAlerts(services, { input, deadline }) {
  await writeSidebarSetting(services.storage.local, { desktopAlerts: input.enabled }, deadline);
  const reply = { action: 'set_alerts', enabled: input.enabled, saved: true };
  if (!input.enabled) return reply;
  const permission = await readAlertPermission(services.notifications, deadline);
  if (permission !== 'denied') return reply;
  return { ...reply, permission: 'denied', next: deniedAlertNext };
}

async function setModel(services, { input, owner, deadline }) {
  const { model, effort } = input;
  const keyId = input.keyId ?? services.tasks?.keyId(owner);
  const saved = await deadline(services.modelKeys.tune({ keyId, model, effort }), 'Saved keys did not respond.');
  return { action: 'set_model', ...saved, next: 'It applies from the next sidebar message.' };
}

function stopOneAgent(services, { input, owner, afterReply }) {
  const targetOwner = toOwner(input.agentId);
  const agents = services.controller.stateFor(owner).agents ?? [];
  const target = agents.find(({ id }) => id === targetOwner);
  if (!target) {
    throw new BrowserToolError(
      `Unknown agentId "${input.agentId}". Call browser_settings with action "get" for current IDs.`,
      toolFailures.invalidCombination,
    );
  }
  const { accepted } = stopAgent(services, targetOwner, { caller: owner, afterReply });
  return {
    action: 'stop_agent',
    agentId: input.agentId,
    accepted,
    releasedTabs: target.tabs.length,
    selfStopped: accepted && targetOwner === owner,
  };
}

function follow(services, { input, owner }) {
  const target = input.agentId === undefined ? owner : toOwner(input.agentId);
  return { action: 'follow', agentId: toAgentId(target), ...services.controller.setFollow(target, input.enabled) };
}

function setGroupName({ controller }, { input, owner }) {
  return controller.setGroupName(owner, input.name);
}

async function stopAll(services, { owner, afterReply }) {
  const releasedTabs = services.controller.sharedTabs();
  const agentsBefore = services.controller.stateFor(owner).agents ?? [];
  const selfStopped = agentsBefore.some(({ id }) => id === owner);
  const { agents, recordings } = await stopAgents(services, { caller: owner, afterReply });
  return {
    action: 'stop_all',
    accepted: true,
    agents,
    releasedTabs,
    recordings,
    schedulesPaused: true,
    selfStopped,
  };
}

const actionHandlers = {
  get: getSettings,
  set_profile: setProfile,
  set_main_tab: setMainTab,
  set_language: setLanguage,
  set_appearance: setAppearance,
  set_alerts: setAlerts,
  set_model: setModel,
  follow,
  set_group_name: setGroupName,
  stop_agent: stopOneAgent,
  stop_all: stopAll,
};

/**
 * @param {object} services
 * @param {{ setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout }} [options]
 */
export function createSettingsControl(services, options = {}) {
  const timerOptions = { setTimeout: options.setTimeout, clearTimeout: options.clearTimeout };
  const deadline = (promise, message) => withBrowserDeadline(promise, message, timerOptions);

  async function call({ input, owner, signal, afterReply }) {
    signal?.throwIfAborted();
    if (!Object.hasOwn(actionHandlers, input.action)) {
      throw new BrowserToolError(`Unknown action "${input.action}".`, toolFailures.invalidCombination);
    }
    return actionHandlers[input.action](services, { input, owner, afterReply, deadline });
  }

  return { call };
}
