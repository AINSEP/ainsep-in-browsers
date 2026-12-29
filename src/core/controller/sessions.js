import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { alertHandoff } from '../alerts.js';
import { webUrl } from '../urls.js';
import { clearAgentActivity, syncAgentGlow, withAgentGlowActivity } from './agent-glow.js';
import { agentFeed, assignAgentColor } from './agent-steps.js';
import { authState, shouldResumeHandoff, waitForHandoff } from './handoff.js';
import { noticeClickNavigation } from './click-navigation.js';
import { cancelOwnerApprovals, cancelTabApprovals } from './approvals.js';
import { createTabFeatures, pointerHoldDisposer } from './tab-features.js';
import { endSession } from './session-keys.js';
import { claimTurn, untilTurn } from './tab-turns.js';

// Give responsive pages a chance to enable dialog events without making a busy renderer hold up sharing.
const dialogWatchGraceMs = 1000;

const siteInActivitySentence = new Set([
  'activityTabShared',
  'activityTabReleased',
  'activityTakeOver',
  'activityScreenshot',
  'activityFileSave',
  'activityPdfSave',
  'activityNavigation',
]);

/** @param {import('../sidebar-language.js').MessageValues & { origin?: string }} [details] */
export function record(context, key, details = {}) {
  const { origin, ...fields } = details;
  const { now, activity, onChange } = context;
  const site = webUrl(origin)?.hostname;
  // Addresses such as file: and about:blank have an empty hostname, so the sentence shows the address instead.
  const values = siteInActivitySentence.has(key) ? { ...fields, origin: site || origin || '' } : fields;
  activity.unshift({ at: now(), ...(site && { site }), copy: { key, values } });
  // Keep recent events short enough to scan alongside the task history.
  activity.splice(12);
  onChange();
}

export function clearPicture(state) {
  if (state) state.picture = undefined;
}

export function release(context, tabId, { announce = false } = {}) {
  const { tabs, onInvalidated, onChange, artifacts } = context;
  const state = tabs.get(tabId);
  if (!tabs.delete(tabId)) return;
  endGrant(context, tabId, state.developer);
  artifacts.dropWhere(state.owner, (entry) => entry.source === 'attachment' && entry.tabId === tabId);
  clearAgentActivity(context, tabId, state);
  state.documentAbort.abort(new TabReleasedError());
  state.pageAbort.abort(new TabReleasedError());
  state.network?.stop();
  state.handoffWait?.resolve(false);
  clearPicture(state);
  onInvalidated(tabId, 'released');
  cancelTabApprovals(context, tabId);
  if (announce) record(context, 'activityTabReleased', { origin: state.origin });
  else onChange();
}

function endGrant({ retiringGrants }, tabId, { lifetime, features }) {
  const { promise, resolve } = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
  retiringGrants.set(tabId, promise);
  lifetime.abort(new TabReleasedError());
  void features.drain().then(() => {
    if (retiringGrants.get(tabId) === promise) retiringGrants.delete(tabId);
    resolve();
  });
}

function observeTabNetwork(browser, tabId) {
  return browser.observeNetwork?.(tabId);
}

export function releaseIfCurrent(context, tabId, state) {
  if (context.tabs.get(tabId) === state) release(context, tabId);
}

/** Ends a session. Its client can continue it with the session key, unless the user stopped the session. */
export function disconnect(context, owner, { stopped = false } = {}) {
  const { clients, requests, tabs, onChange, artifacts } = context;
  endSession(context, owner, { stopped });
  clients.delete(owner);
  context.clientApprovals.delete(owner);
  resumeTask(context, owner);
  context.onDisconnect(owner);
  context.agentSteps.delete(owner);
  context.agentColors.delete(owner);
  context.groupSessions.delete(owner);
  context.follow.tabs.delete(owner);
  if (context.follow.owner === owner) context.follow.owner = undefined;
  requests.delete(owner);
  for (const [tabId, tab] of tabs) if (tab.owner === owner) release(context, tabId);
  artifacts.dropOwner(owner);
  onChange();
}

export function connect(context, owner, label) {
  const { clients, onChange } = context;
  clients.set(owner, label);
  if (owner.startsWith('agent:') && !context.groupSessions.has(owner)) {
    context.groupSessions.set(owner, { ordinal: ++context.nextGroupOrdinal, name: '' });
    assignAgentColor(context.agentColors, owner);
  }
  onChange();
}

export function stop(context) {
  const { requests, tabs, artifacts } = context;
  context.paused = true;
  context.stopEpoch++;
  context.agentSteps.clear();
  context.follow.tabs.clear();
  context.follow.owner = undefined;
  context.endedSessions.clear();
  requests.clear();
  for (const owner of context.taskPauses.keys()) resumeTask(context, owner);
  for (const id of tabs.keys()) release(context, id);
  artifacts.clear();
  record(context, 'activityStoppedReleased');
}

function resumeTask(context, owner) {
  const pause = context.taskPauses.get(owner);
  context.taskPauses.delete(owner);
  pause?.abort();
}

export async function setTaskPaused(context, owner, paused) {
  const isPaused = context.taskPauses.has(owner);
  if (paused !== isPaused) {
    const cleanup = paused ? pauseTask(context, owner) : resumeTask(context, owner);
    const label = context.clients.get(owner);
    record(context, paused ? 'activityTaskPaused' : 'activityTaskResumed', { agent: label });
    await cleanup;
  }
  return { paused };
}

async function pauseTask(context, owner) {
  context.taskPauses.set(owner, new AbortController());
  cancelOwnerApprovals(context, owner);
  const owned = [...context.tabs.values()].filter((tab) => tab.owner === owner);
  await Promise.all(owned.map((tab) => pointerHoldDisposer(tab)?.()));
}

function waitForResume(pause, signal) {
  const gate = signal ? AbortSignal.any([pause.signal, signal]) : pause.signal;
  return new Promise((resolve) => gate.addEventListener('abort', () => resolve(undefined), { once: true }));
}

export async function waitForTask(context, owner, signal) {
  const { stopEpoch } = context;
  for (let pause = context.taskPauses.get(owner); pause; pause = context.taskPauses.get(owner)) {
    signal?.throwIfAborted();
    await waitForResume(pause, signal);
  }
  signal?.throwIfAborted();
  if (stopEpoch !== context.stopEpoch || !context.clients.has(owner)) throw new Error('The task stopped.');
}

class TabNotSharedError extends BrowserToolError {
  constructor(owner) {
    const next = owner?.startsWith('agent:') ? ' Call browser_request_tab with its tabId to use it.' : '';
    super(`This tab is not shared with your session.${next}`, toolFailures.noAccess);
    this.name = 'TabNotSharedError';
  }
}

export class TabReleasedError extends Error {
  constructor() {
    super('The tab was released.');
    this.name = 'TabReleasedError';
  }
}

export function requireSharedTab({ tabs, clients, paused }, owner, tabId) {
  const state = tabs.get(tabId);
  if (paused || !clients.has(owner) || state?.owner !== owner) throw new TabNotSharedError(owner);
  return state;
}

export function getShared(context, owner, tabId) {
  return resolveShared(context, owner, { tabId });
}

export function getSharedForNavigation(context, owner, tabId) {
  return resolveShared(context, owner, { tabId, allowBlank: true });
}

function resolveShared(context, owner, request) {
  return withReportedIcon(context, request.tabId, (latest) => resolveGrant(context, owner, { ...request, latest }));
}

// A browser reports a page's icon once. A tab read that then waits for a permission check can predate that report,
// and a tab that is still being shared has no grant to keep it. `latest` adds a report made during `run` to a read.
async function withReportedIcon({ iconWatchers }, tabId, run) {
  let reported;
  const watch = (id, favIconUrl) => {
    if (id === tabId) reported = favIconUrl;
  };
  iconWatchers.add(watch);
  try {
    return await run((tab) => (reported === undefined ? tab : { ...tab, favIconUrl: reported }));
  } finally {
    iconWatchers.delete(watch);
  }
}

// An access answer is stale only if the origin moved past the checked address. A move the tab read saw is covered.
function movedPastCheck({ origin }, previousOrigin, checked) {
  return origin !== previousOrigin && checked?.origin !== origin;
}

async function resolveGrant(context, owner, { tabId, allowBlank = false, latest }) {
  const { tabs, browser } = context;
  const state = requireSharedTab(context, owner, tabId);
  const previousOrigin = state.origin;
  const { tab, url, provisional } = await readSharedTab(context, tabId, { state, allowBlank });
  const accessUrl = provisional ? new URL(state.origin) : url;
  const allowed = accessUrl && (await browser.hasAccess(accessUrl));
  if (movedPastCheck(state, previousOrigin, accessUrl))
    throw new BrowserToolError('The page is still changing. Try again once it loads.', toolFailures.navigation);
  if (!allowed) {
    releaseIfCurrent(context, tabId, state);
    throw new BrowserToolError(
      'The tab left the web or access was revoked. Share it again in AINSEP.',
      toolFailures.noAccess,
    );
  }
  if (tabs.get(tabId) !== state || context.paused) throw new TabReleasedError();
  state.tab = latest(tab);
  if (!provisional && url && url.origin !== state.origin) tabChanged(context, tabId, { url: url.href });
  return { state, url: /** @type {URL} */ (url), tab };
}

async function readSharedTab(context, tabId, { state, allowBlank }) {
  let tab;
  try {
    tab = await context.browser.tab(tabId);
  } catch (error) {
    releaseIfCurrent(context, tabId, state);
    throw error;
  }
  const url = webUrl(tab.url);
  // Firefox can report a complete about:blank while switching processes for a web navigation. A tab shared on a
  // blank page has the origin "null", so its blank address is the page itself.
  const provisional = tab.url === 'about:blank' && state.origin !== 'null';
  if ((provisional && !allowBlank) || (!url && tab.status === 'loading'))
    throw new BrowserToolError('The page is still changing. Try again once it loads.', toolFailures.navigation);
  return { tab, url, provisional };
}

/** @typedef {{tabId: number, origin: string, owner: string, panel: string, transfer?: boolean, opened?: boolean}} ShareRequest */
/**
 * @param {any} context
 * @param {ShareRequest} request
 * @param {() => boolean} [canCommit]
 */
export function share(context, request, canCommit) {
  return withReportedIcon(context, request.tabId, (latest) => commitShare(context, request, { canCommit, latest }));
}

async function commitShare(
  context,
  /** @type {ShareRequest} */ { tabId, origin, owner, panel, transfer, opened },
  { canCommit, latest },
) {
  const { clients, requests, browser, tabs } = context;
  const startedAt = context.stopEpoch;
  assertShareConnection(context, { owner, panel }, 'That connection is no longer waiting.');
  const current = await readShareDestination(browser, tabId, { opened, origin });
  if (!current) return null;
  if (canCommit && !canCommit()) return false;
  if (startedAt !== context.stopEpoch) throw new Error('Ainsep stopped while the share was pending.');
  assertCanTransfer(tabs.get(tabId), { owner, transfer });
  assertShareConnection(context, { owner, panel }, 'The connection closed.');
  release(context, tabId);
  context.paused = false;
  saveShare(context, latest(current), { tabId, owner, origin });
  const grant = tabs.get(tabId);
  // An adoption still awaiting its opener check cannot grant a different tab on replacement.
  grant.opening = opened;
  const watching = waitForDialogWatch(context, watchSharedDialogs(context, tabId, grant));
  if (panel !== owner) requests.delete(owner);
  record(context, 'activityTabShared', { origin, agent: clients.get(owner) });
  const grouped = opened ? await markOpenActivity(context, { tabId, owner }) : false;
  await watching;
  grant.opening = false;
  if (opened && (!canCommit() || tabs.get(tabId) !== grant)) {
    releaseIfCurrent(context, tabId, grant);
    return false;
  }
  return { tab: current, grouped, grant };
}

async function readShareDestination(browser, tabId, selection) {
  const url = shareDestination(await browser.tab(tabId), selection);
  if (!url) return null;
  const allowed = await browser.hasAccess(url);
  // Apply the permission result only if it still describes the tab we are about to share.
  const current = await browser.tab(tabId);
  if (!shareDestination(current, selection)) return null;
  if (!allowed) throw new Error('The selected tab changed or browser access was declined.');
  return current;
}

async function waitForDialogWatch({ setTimer, clearTimer }, watching) {
  if (!watching) return;
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimer(resolve, dialogWatchGraceMs);
  try {
    await Promise.race([watching, promise]);
  } finally {
    clearTimer(timer);
  }
}

function watchSharedDialogs(context, tabId, state) {
  const { dialogs } = context;
  if (!dialogs) return;
  const { owner, developer } = state;
  const {
    features,
    lifetime: { signal },
  } = developer;
  const check = async () => {
    signal.throwIfAborted();
    await getSharedForNavigation(context, owner, tabId);
    signal.throwIfAborted();
  };
  const ready = dialogs.watchShared({ tabId, features, signal, check }).catch(() => {
    // A tab can still be shared when Chrome denies debugger access or its grant ends during startup.
  });
  // A replaced grant can be awaiting completion of a callback that re-shares the tab.
  if (!context.retiringGrants.has(tabId)) return ready;
}

function shareDestination(current, { opened, origin }) {
  const url = webUrl(current.url);
  // A new tab can redirect between lookups. Only that case should retry the load poll.
  if (opened && url?.origin !== origin) return null;
  if (!url || url.origin !== origin) {
    throw new Error('The selected tab changed or browser access was declined.');
  }
  return url;
}

function assertCanTransfer(previous, { owner, transfer }) {
  if (previous && previous.owner !== owner && !transfer)
    throw new Error('This tab already has an owner. Use Transfer to move it.');
}

function markOpenActivity(context, scope) {
  return withAgentGlowActivity(context, scope, async (result) => Boolean(await result));
}

function saveShare(context, current, { tabId, owner, origin }) {
  // Native MCP sessions use the agent namespace. Sidebar shares stay available for manual use.
  const agent = owner.startsWith('agent:');
  const lifetime = new AbortController();
  const developer = {
    generation: context.newGrantId(),
    lifetime,
    features: createTabFeatures(lifetime.signal, context.retiringGrants.get(tabId)),
  };
  context.tabs.set(tabId, {
    owner,
    agent,
    tab: current,
    acting: 0,
    hiddenGlow: 0,
    origin,
    committedUrl: current.url,
    commitRevision: 0,
    loadsStarted: 0,
    refs: new Map(),
    files: new Map(),
    popups: new Set(),
    downloadIds: new Set(),
    downloadWatches: new Map(),
    closed: false,
    documentRevision: 0,
    developer,
    documentAbort: new AbortController(),
    // Lasts until the document is replaced. documentAbort also ends when a load starts, which a leave prompt can still stop.
    pageAbort: new AbortController(),
    logReadingStarted: false,
    network: observeTabNetwork(context.browser, tabId),
  });
}

export function replaceShare(context, tabId, replacement) {
  const state = context.tabs.get(tabId);
  if (!state) return;
  state.closed = true;
  release(context, tabId);
  if (replacement === undefined || context.tabs.has(replacement) || state.opening) return;
  // Replacement is a new document. Start fresh observers and references, retaining only tab-level state.
  // As on navigation, getShared reads the live URL and rechecks host access before use.
  const { owner, origin, popups, downloadIds, handoff } = state;
  saveShare(context, { ...state.tab, id: replacement }, { tabId: replacement, owner, origin });
  const next = context.tabs.get(replacement);
  void watchSharedDialogs(context, replacement, next);
  // Follow must treat the replacement as the same tab, or the agent's next call pulls the user back to it.
  if (context.follow.tabs.get(owner) === tabId) context.follow.tabs.set(owner, replacement);
  next.popups = popups;
  next.downloadIds = downloadIds;
  if (handoff) {
    next.handoff = { ...handoff, tabId: replacement };
    next.handoffWait = Promise.withResolvers();
    // The first alert ended with the old tab, which a click could no longer open.
    void alertHandoff(context, next);
  }
  context.onChange();
}

function assertShareConnection({ clients, requests }, { owner, panel }, message) {
  if (!clients.has(owner) || (owner !== panel && !requests.has(owner))) throw new Error(message);
}

function updateTabIcon(state, change) {
  const previous = state.tab;
  const url = change.url ?? previous.url;
  const moved = url !== previous.url;
  if (moved || change.favIconUrl !== undefined) {
    // pushState and hash changes report no icon again, so a move within one site keeps the icon it has.
    const kept = webUrl(url)?.origin === webUrl(previous.url)?.origin ? previous.favIconUrl : undefined;
    state.tab = { ...previous, url, favIconUrl: change.favIconUrl ?? kept };
  }
}

export function tabChanged(context, tabId, change) {
  const { tabs, onInvalidated, onChange } = context;
  if (change.favIconUrl !== undefined) for (const watch of context.iconWatchers) watch(tabId, change.favIconUrl);
  const state = tabs.get(tabId);
  if (!state) return;
  updateTabIcon(state, change);
  if (!change.url && change.status !== 'loading') return;
  if (change.status === 'loading') state.loadsStarted++;
  // A provisional blank during a process swap invalidates references. A subsequent read checks the final URL.
  if (change.url && change.url !== 'about:blank') {
    // Hash and pushState changes can update the tab URL without a new document commit.
    noticeClickNavigation(context.clickNavigations, tabId, { url: change.url, committed: false });
    const url = webUrl(change.url);
    if (!url) {
      release(context, tabId);
      return;
    }
    state.origin = url.origin;
  }
  invalidateDocument(state);
  state.refs = new Map();
  clearPicture(state);
  onInvalidated(tabId, 'navigating');
  cancelTabApprovals(context, tabId);
  onChange();
}

export function frameChanged(context, { tabId, frameId, documentId, url }) {
  const { tabs, onChange } = context;
  const state = tabs.get(tabId);
  if (!state) return;
  if (frameId === 0) {
    state.commitRevision++;
    state.committedUrl = url;
    noticeClickNavigation(context.clickNavigations, tabId, { url });
    invalidateDocument(state);
    state.pageAbort.abort(new Error('The page changed.'));
    state.pageAbort = new AbortController();
    clearPicture(state);
    void syncAgentGlow(context, tabId);
  }
  if (
    frameId === 0 ||
    [...state.refs.values()].some((entry) => entry.frameId === frameId && entry.documentId !== documentId)
  ) {
    state.refs = new Map();
  }
  onChange();
}

function invalidateDocument(state) {
  state.documentRevision++;
  state.documentAbort.abort(new Error('The page or session changed.'));
  state.documentAbort = new AbortController();
}

export async function attachFiles(context, tabId, { origin, files }) {
  const { tabs, onChange, artifacts } = context;
  const state = tabs.get(tabId);
  if (!state || state.origin !== origin) throw new Error('Share this tab before choosing attachments.');
  await getShared(context, state.owner, tabId);
  if (tabs.get(tabId) !== state || state.origin !== origin) throw new TabReleasedError();
  if (!Array.isArray(files)) throw new Error('Provide a list of attachments.');
  const staged = stageAttachments(files);
  artifacts.dropWhere(state.owner, (entry) => entry.source === 'attachment' && entry.tabId === tabId);
  state.files = storeAttachments(artifacts, staged, { owner: state.owner, tabId });
  onChange();
}

function stageAttachments(files) {
  return files.map((file) => {
    assertValidAttachment(file);
    // Each base64 quartet encodes three bytes, minus one byte for each padding character.
    const bytes = (file.data.length / 4) * 3 - Number(file.data.endsWith('=')) - Number(file.data.endsWith('=='));
    return { name: file.name, mimeType: file.mimeType, data: file.data, bytes };
  });
}

function storeAttachments(artifacts, files, { owner, tabId }) {
  const stored = new Map();
  for (const file of files) {
    const artifact = artifacts.add(owner, { ...file, source: 'attachment', tabId });
    stored.set(artifact.id, artifact);
  }
  return stored;
}

// Far longer than any real file name or type. The label is repeated in replies, so it cannot be unbounded.
const maxAttachmentLabel = 4_096;

function assertValidAttachment(file) {
  if (
    !hasValidAttachmentName(file) ||
    typeof file.data !== 'string' ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data) ||
    file.data.length % 4 ||
    typeof file.mimeType !== 'string' ||
    file.mimeType.length > maxAttachmentLabel
  ) {
    throw new Error('An attachment could not be read.');
  }
}

function hasValidAttachmentName(file) {
  const name = file?.name;
  // A name with a path separator would read as a location rather than a file name.
  if (typeof name !== 'string' || !name || name.length > maxAttachmentLabel || /[\\/]/.test(name)) return false;
  for (let index = 0; index < name.length; index++) {
    if (name.charCodeAt(index) <= 0x1f) return false;
  }
  return true;
}

// The page state from before the sign-in tells later whether it is complete.
function showSignIn({ browser }, state, url) {
  const { tabId } = state.handoff;
  state.handoffStart = authState(browser, tabId, url).catch(() => undefined);
  void browser.focusTab?.(tabId).catch(() => {});
}

// An agent ends the handoff it asked for. A person who took the tab over hands it back with Continue.
function endOwnHandoff(context, { tabId, state }) {
  if (!state.handoff) return { tabId, status: 'ready' };
  if (state.handoff.byPerson) throw new Error('The user took over this tab. Use wait until they click Continue.');
  return resumeHandoff(context, state.handoff.id, tabId);
}

// Actions which read or end a handoff rather than start one.
const handoffActions = {
  wait: (_context, { tabId, state, signal }) => waitForHandoff(state.handoffWait, { tabId, signal }),
  status: (_context, { tabId, state }) => ({ tabId, status: state.handoff ? 'waiting_for_user' : 'ready' }),
  resume: endOwnHandoff,
};

// The turn is held until the handoff is set, so calls behind the request see it.
async function queuedHandoff(context, owner, request) {
  const turn = claimTurn(context.busy, request.tabId);
  try {
    await untilTurn(turn, request.signal);
    return await startHandoff(context, await getShared(context, owner, request.tabId), request);
  } finally {
    turn.release();
  }
}

export async function handoff(context, owner, request) {
  const { tabId, action, signal, interrupt } = request;
  const shared = await getShared(context, owner, tabId);
  const { state } = shared;
  if (Object.hasOwn(handoffActions, action)) return handoffActions[action](context, { tabId, state, signal });
  // The person's take-over starts at once. An agent's request takes its turn behind the calls already running.
  if (!interrupt && context.busy.has(tabId)) return queuedHandoff(context, owner, request);
  return startHandoff(context, shared, request);
}

async function startHandoff(context, { state, url }, { tabId, reason, instructions, interrupt }) {
  const { newId, clients } = context;
  if (state.handoff) return { tabId, status: 'waiting_for_user' };
  const stopHold = pointerHoldDisposer(state);
  if (interrupt) invalidateDocument(state);
  clearPicture(state);
  state.refs = new Map();
  const card = { id: newId(), tabId, origin: url.origin, label: clients.get(state.owner), reason, instructions };
  state.handoff = interrupt ? { ...card, byPerson: true } : card;
  state.handoffWait = Promise.withResolvers();
  await stopHold?.();
  if (['login', 'verification'].includes(reason)) showSignIn(context, state, url);
  record(context, 'activityTakeOver', { origin: url.origin });
  // A user who clicked Take over already knows.
  if (!interrupt) void alertHandoff(context, state);
  return {
    tabId,
    status: 'waiting_for_user',
    next: 'Ask the user to complete the step and click Continue in the sidebar. Call browser_handoff with action wait.',
  };
}

export function takeOver(context, tabId) {
  cancelTabApprovals(context, tabId);
  const owner = context.tabs.get(tabId)?.owner;
  return handoff(context, owner, {
    tabId,
    action: 'request',
    reason: 'manual',
    interrupt: true,
    instructions: undefined,
    signal: undefined,
  });
}

export async function resumeHandoff(context, id, tabId) {
  const { tabs } = context;
  const state = tabs.get(tabId);
  if (!state?.handoff || state.handoff.id !== id) throw new Error('This handoff is no longer waiting.');
  const { url } = await getShared(context, state.owner, tabId);
  if (tabs.get(tabId) !== state || state.handoff?.id !== id) throw new Error('This handoff already resumed.');
  state.handoff = undefined;
  state.handoffWait.resolve(true);
  state.handoffWait = undefined;
  state.handoffStart = undefined;
  state.refs = new Map();
  record(context, 'activitySessionResumed', { origin: url.origin });
  return { tabId, status: 'ready' };
}

export async function completeHandoffAfterNavigation(context, { tabId, frameId, documentId }) {
  const state = context.tabs.get(tabId);
  const card = state?.handoff;
  if (frameId !== 0 || !card || !state.handoffStart) return;
  const initial = await state.handoffStart;
  try {
    const { url } = await getShared(context, state.owner, tabId);
    const current = await authState(context.browser, tabId, url);
    if (shouldResumeHandoff(initial, current, { documentId, reason: card.reason }))
      await resumeHandoff(context, card.id, tabId);
  } catch {
    // A redirect or release may have replaced the document. Continue remains available.
  }
}

export function stateFor(context, panel, active) {
  const { tabs, clients, requests, approvals, activity } = context;
  const url = webUrl(active?.url);
  const share = tabs.get(active?.id);
  return {
    paused: context.paused,
    ...(context.taskPauses.has(panel) && { taskPaused: true }),
    panel,
    activity,
    active: url && {
      id: active.id,
      documentRevision: share?.documentRevision,
      origin: url.origin,
      // Enough for any real title. Some sites put whole messages in it.
      title: (active.title ?? url.hostname).slice(0, 1_000),
      owner: share?.owner,
      ownerLabel: clients.get(share?.owner),
      attachments: [...(share?.files.values() ?? [])].map(({ name }) => name),
    },
    requests: [...requests].map(([id, label]) => ({ id, label })),
    approvals: [...approvals].map(([id, { description, origin, label }]) => ({ id, description, origin, label })),
    agents: agentFeed(context),
    handoffs: [...tabs.values()].flatMap((tab) => (tab.handoff ? [tab.handoff] : [])),
  };
}

export function requestTab({ requests, clients, onChange }, owner) {
  requests.set(owner, clients.get(owner));
  onChange();
  return { status: 'waiting_for_user', next: 'Ask the user to open AINSEP and share a tab with this session.' };
}

export function listAttachments(state) {
  if (state.handoff) throw new Error('The tab is waiting for you to resume it in the sidebar.');
  return { files: [...state.files].map(([id, { name, mimeType }]) => ({ id, name, mimeType })) };
}
