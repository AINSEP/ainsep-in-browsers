import { safeUrl, webUrl } from '../urls.js';
import { ask } from './approvals.js';
import { record, release, share } from './sessions.js';

// A tab normally commits its first page within this window. Keeping it short leaves the
// companion's 110 s call budget for the 100 s approval that can precede it.
const loadWindowMs = 4500;
// Several lookups per second notice a commit quickly without flooding the tabs API.
const loadPollMs = 125;
const unsharedSite = Object.freeze({
  shared: false,
  observed:
    'The tab did not reach the approved site in time, so it is not shared. Ask the user to share it if access is still needed.',
});

export function siteApproved({ siteGrants }, owner, origin) {
  return siteGrants.get(owner)?.has(origin) === true;
}

export async function approveSite(context, owner, { url, tabId, signal }) {
  const { browser, clients, siteGrants } = context;
  if (siteApproved(context, owner, url.origin) && (await browser.hasAccess(url))) return;
  const startedAt = context.stopEpoch;
  const description = `Open ${safeUrl(url.href)} and let this session open other pages on ${url.origin}`;
  if (!(await ask(context, { owner, tabId, origin: url.origin, description, site: true, signal }))) {
    throw new Error('Site approval declined, cancelled, or timed out.');
  }
  assertApprovalCurrent(context, owner, startedAt);
  if (!(await browser.hasAccess(url))) throw new Error('The browser did not grant access to this site.');
  assertApprovalCurrent(context, owner, startedAt);
  const grants = siteGrants.get(owner) ?? new Set();
  grants.add(url.origin);
  siteGrants.set(owner, grants);
  record(context, `Approved ${url.origin} for ${clients.get(owner)}.`);
}

function assertApprovalCurrent(context, owner, startedAt) {
  if (!context.clients.has(owner) || startedAt !== context.stopEpoch) {
    throw new Error('The session ended or stopped during site approval.');
  }
}

export async function shareLoadedTab(context, owner, request) {
  const { browser, now, setTimer } = context;
  const { tabId, origin, canShare } = request;
  const until = now() + loadWindowMs;
  while (now() < until && canShare()) {
    let tab;
    try {
      tab = await browser.tab(tabId);
    } catch {
      return undefined;
    }
    const readiness = loadReadiness(tab, request);
    if (readiness === 'changed') return undefined;
    if (readiness === 'ready') {
      return (await share(context, { tabId, origin, owner, panel: owner }, canShare)) ? tab : undefined;
    }
    await new Promise((resolve) => setTimer(resolve, loadPollMs));
  }
  return undefined;
}

function loadReadiness(tab, { origin, leaving, canShare, requireComplete }) {
  const committed = webUrl(tab?.url)?.origin;
  if ((committed && committed !== origin && committed !== leaving) || !canShare()) return 'changed';
  if (committed !== origin || (requireComplete && tab.status !== 'complete')) return 'pending';
  return 'ready';
}

export async function openSite(context, owner, { input: { url: destination }, signal }) {
  const { browser, clients } = context;
  const url = webUrl(destination);
  if (!url) throw new Error('Open an HTTP(S) web page.');
  await approveSite(context, owner, { url, signal });
  signal?.throwIfAborted();
  const startedAt = context.stopEpoch;
  const canShare = () => !signal?.aborted && clients.has(owner) && startedAt === context.stopEpoch;
  const opened = await browser.openBackgroundTab(url.href);
  const tab = await shareLoadedTab(context, owner, { tabId: opened.id, origin: url.origin, canShare });
  if (!tab) return { tabId: opened.id, opened: true, ...unsharedSite };
  const grouped = await browser.groupTab(tab, owner, clients.get(owner));
  return { tabId: tab.id, url: safeUrl(tab.url), opened: true, shared: true, grouped };
}

export async function navigateToSite(context, owner, { tabId, from, to, signal }) {
  const { browser, clients, tabs } = context;
  const startedAt = context.stopEpoch;
  // The grant follows the tab only to the approved origin, so the old one ends before the page changes.
  release(context, tabId);
  await browser.navigate(tabId, to.href);
  record(context, `Navigation requested from ${from.origin} to ${to.origin}.`);
  const canShare = () => !signal?.aborted && clients.has(owner) && startedAt === context.stopEpoch && !tabs.has(tabId);
  const tab = await shareLoadedTab(context, owner, { tabId, origin: to.origin, leaving: from.origin, canShare });
  if (!tab) return { tabId, dispatched: true, ...unsharedSite };
  return { tabId, url: safeUrl(tab.url), dispatched: true, shared: true };
}
