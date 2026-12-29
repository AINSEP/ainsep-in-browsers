import { BrowserToolError, toolErrorFields, toolFailures } from '../../protocol/errors.js';
import { safeUrl, webUrl } from '../urls.js';
import { followAgentTab } from './agent-glow.js';
import { noteAgentStep } from './agent-steps.js';
import { openerField } from './popups.js';
import { continueSession } from './session-keys.js';
import { record, share, TabReleasedError } from './sessions.js';
import { wakeTab } from './sleeping-tabs.js';

// A long tab strip must not crowd out the rest of the reply. An offset or a query reaches the tabs past this point.
const listedTabs = 200;
// Enough for any real title. Some sites put whole messages in it.
const titleLength = 1_000;

export async function listOpenTabs(context, owner, { query = '', offset = 0 }) {
  const words = searchable(query).split(' ');
  const { browser } = context;
  const [open, current] = await Promise.all([browser.openTabs(), browser.activeTab?.().catch(() => undefined)]);
  const active = (tab) => current?.id !== undefined && tab.id === current.id;
  const found = open
    .filter((tab) => webUrl(tab.url) && matches(tab, words))
    .sort((a, b) => Number(active(b)) - Number(active(a)) || lastUsed(b) - lastUsed(a));
  const end = offset + listedTabs;
  return {
    tabs: found.slice(offset, end).map((tab) => describe(context, owner, { ...tab, active: active(tab) })),
    ...rest(found.length, end),
    paused: context.paused,
    untrustedPageContent: true,
  };
}

function rest(total, end) {
  if (total <= end) return {};
  const next = 'Pass nextOffset as offset to list more tabs, or a query to search every title and address.';
  return { omitted: total - end, nextOffset: end, next };
}

// Any run of white space separates words, so a query also matches across a title's line breaks.
const searchable = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();

function matches({ title = '', url }, words) {
  const text = searchable(`${title} ${url}`);
  return words.every((word) => text.includes(word));
}

// Preserve window order when the browser provides no last-used timestamp.
const lastUsed = ({ lastAccessed = 0 }) => lastAccessed;

function describe(context, owner, tab) {
  const { id, title = '', url, windowId, active } = tab;
  const holder = context.tabs.get(id)?.owner;
  return {
    tabId: id,
    title: title.slice(0, titleLength),
    url: safeUrl(url),
    windowId,
    ...openerField(context, tab),
    ...(active && { active }),
    ...(holder === owner && { shared: true }),
    ...(holder && holder !== owner && { sharedWith: context.clients.get(holder) }),
  };
}

// The agent takes the tab directly, also from another agent. Only the person's take-over stands in the way.
export async function takeOpenTab(context, owner, { input: { tabId }, signal }) {
  const claim = await claimOpenTab(context, owner, { tabId, signal });
  const { tab } = claim;
  context.requests.delete(owner);
  if (claim.state.agent) followAgentTab(context, owner, tabId);
  return { ...takenTab(context, tab), ...(tab.discarded && (await wakeTab(context, claim, signal))) };
}

/** Takes back every tab the session had before its client restarted. A tab that is gone does not hold up the others. */
export async function takeSessionTabs(context, owner, sessionKey) {
  await context.sessionCheckpoint?.ready;
  const { label, tabIds } = continueSession(context, owner, sessionKey);
  context.requests.delete(owner);
  record(context, 'activityReconnected', { agent: label });
  const tabs = await Promise.all(tabIds.map((tabId) => takeBack(context, owner, tabId)));
  return { tabs, untrustedPageContent: true };
}

async function takeBack(context, owner, tabId) {
  try {
    // A sleeping tab is woken by the first tool that needs its page.
    const { tab } = await claimOpenTab(context, owner, { tabId });
    return takenTab(context, tab);
  } catch (error) {
    return { tabId, shared: false, ...toolErrorFields(error) };
  }
}

function takenTab(context, tab) {
  const { id, title = '', url } = tab;
  return {
    tabId: id,
    title: title.slice(0, titleLength),
    url: safeUrl(url),
    shared: true,
    ...openerField(context, tab),
  };
}

async function claimOpenTab(context, owner, { tabId, signal = undefined }) {
  const { browser, tabs, stopEpoch } = context;
  const held = tabs.get(tabId);
  assertNotTakenOver(context, owner, held);
  const tab = await findTab(browser, tabId);
  const url = webUrl(tab.url);
  if (!url) throw new Error('That tab does not show a web page that AINSEP can use.');
  if (held?.owner === owner) {
    if (tabs.get(tabId) !== held) throw new TabReleasedError();
    signal?.throwIfAborted();
    return { tab, state: held };
  }
  const unchanged = () => {
    if (signal?.aborted || tabs.get(tabId) !== held || context.stopEpoch !== stopEpoch) return false;
    assertNotTakenOver(context, owner, held);
    return true;
  };
  const request = { tabId, origin: url.origin, owner, panel: owner, transfer: Boolean(held) };
  const shared = await share(context, request, unchanged);
  if (!shared) {
    signal?.throwIfAborted();
    throw new Error(
      'Another session took the tab at the same moment, or the user stopped it. List the open tabs again.',
    );
  }
  noteAgentStep(context, owner, { name: 'browser_request_tab', input: { tabId } });
  return { tab: shared.tab, state: shared.grant };
}

// Moving an agent's tab ends its handoff, which must not undo the person's Take over.
function assertNotTakenOver({ clients }, owner, held) {
  if (!held?.agent || held.owner === owner || !held.handoff?.byPerson) return;
  throw new BrowserToolError(
    `The user took over that tab from ${clients.get(held.owner)}. Wait until they click Continue, or choose another tab.`,
    toolFailures.noAccess,
  );
}

async function findTab(browser, tabId) {
  try {
    return await browser.tab(tabId);
  } catch {
    throw new BrowserToolError('That tab is closed. List the open tabs again.', toolFailures.tabClosed);
  }
}
