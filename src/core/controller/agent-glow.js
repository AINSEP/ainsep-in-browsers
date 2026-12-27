import { BrowserToolError, toolFailures } from '../../protocol/errors.js';

// Bridge the gap between back-to-back tools so the page and tab strip don't flicker.
const activityLingerMs = 3000;

export function setFollow(context, owner, enabled) {
  const { follow, clients } = context;
  if (!owner.startsWith('agent:') || !clients.has(owner)) {
    throw new BrowserToolError('That agent is no longer connected.', toolFailures.invalidCombination);
  }
  if (enabled === (follow.owner === owner)) return { enabled };
  follow.owner = enabled ? owner : undefined;
  const last = follow.tabs.get(owner);
  if (enabled && context.tabs.get(last)?.owner === owner) activateFollowedTab(context, last);
  context.onChange();
  return { enabled };
}

function activateFollowedTab({ browser }, tabId) {
  // A tab can close or become hidden between the tool starting and the browser accepting activation.
  void browser.activateTab(tabId).catch(() => {});
}

export function followAgentTab(context, owner, tabId) {
  const { follow } = context;
  if (follow.tabs.get(owner) === tabId) return;
  follow.tabs.set(owner, tabId);
  if (follow.owner === owner) activateFollowedTab(context, tabId);
}

function sessionGroupName({ groupSessions, clients }, owner) {
  const { name, ordinal } = groupSessions.get(owner);
  return `AINSEP · ${name || clients.get(owner)} · ${ordinal}`;
}

export async function setGroupName(context, owner, name) {
  const session = context.groupSessions.get(owner);
  if (!session)
    throw new BrowserToolError('Only connected agents can name their tab groups.', toolFailures.invalidCombination);
  session.name = name;
  const groupName = sessionGroupName(context, owner);
  const result = await context.browser.renameAgentGroups(owner, groupName);
  return { groupName, ...result };
}

export function syncAgentGlow({ browser, tabs }, tabId) {
  const state = tabs.get(tabId);
  if (!state?.agent || (!state.acting && state.glowTimer === undefined)) return;
  return browser.setAgentGlow?.(tabId, state.hiddenGlow ? 'hidden' : 'active');
}

function beginActivity(context, tabId, state) {
  const showing = state.acting || state.glowTimer !== undefined;
  const { clearTimer } = context;
  clearTimer(state.glowTimer);
  state.glowTimer = undefined;
  state.acting++;
  followAgentTab(context, state.owner, tabId);
  if (!showing) {
    void syncAgentGlow(context, tabId);
    state.grouped = context.browser.groupTab?.(state.tab, state.owner, sessionGroupName(context, state.owner));
  }
  context.onChange();
}

function endActivity(context, tabId, state) {
  const { tabs, setTimer } = context;
  if (tabs.get(tabId) !== state) return;
  state.acting--;
  if (!state.acting) {
    state.glowTimer = setTimer(() => {
      state.glowTimer = undefined;
      void context.browser.setAgentGlow?.(tabId, 'idle');
      void context.browser.ungroupTab?.(tabId);
    }, activityLingerMs);
  }
  context.onChange();
}

export function clearAgentActivity(context, tabId, state) {
  if (!state.agent) return;
  const { clearTimer } = context;
  clearTimer(state.glowTimer);
  state.glowTimer = undefined;
  state.acting = 0;
  void context.browser.setAgentGlow?.(tabId, 'off');
  void context.browser.ungroupTab?.(tabId);
}

export async function withAgentGlowActivity(context, { tabId, owner }, run) {
  const state = context.tabs.get(tabId);
  if (!state?.agent || state.owner !== owner) return run();
  beginActivity(context, tabId, state);
  try {
    return await run(state.grouped);
  } finally {
    endActivity(context, tabId, state);
  }
}

async function syncPageOverlays(context, tabId, state) {
  await Promise.all([syncAgentGlow(context, tabId), state.highlight?.suspend(Boolean(state.hiddenGlow))]);
}

export async function withPageOverlaysHidden(context, tabId, capture) {
  const state = context.tabs.get(tabId);
  if (!state) return capture();
  state.hiddenGlow++;
  try {
    await syncPageOverlays(context, tabId, state);
    return await capture();
  } finally {
    state.hiddenGlow--;
    await syncPageOverlays(context, tabId, state);
  }
}
