import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { safeUrl, webUrl } from '../urls.js';
import { noteAgentStep } from './agent-steps.js';
import { share } from './sessions.js';

// A long tab strip must not crowd out the rest of the reply. A query reaches the tabs past this point.
const listedTabs = 50;
// Enough to recognize a page. Some sites put whole messages in the title.
const titleLength = 160;

export async function listOpenTabs(context, owner, { query = '' }) {
  const words = searchable(query).split(' ');
  const found = (await context.browser.openTabs())
    .filter((tab) => webUrl(tab.url) && matches(tab, words))
    .sort((a, b) => lastUsed(b) - lastUsed(a));
  const omitted = Math.max(0, found.length - listedTabs);
  return {
    tabs: found.slice(0, listedTabs).map((tab) => describe(context, owner, tab)),
    ...(omitted && { omitted, next: 'Pass a query to search the titles and addresses of every open tab.' }),
    paused: context.paused,
    untrustedPageContent: true,
  };
}

// Any run of white space separates words, so a query also matches across a title's line breaks.
const searchable = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();

function matches({ title = '', url }, words) {
  const text = searchable(`${title} ${url}`);
  return words.every((word) => text.includes(word));
}

// Chrome 120 does not report when a tab was last used, so its tabs keep their window order.
const lastUsed = ({ lastAccessed = 0 }) => lastAccessed;

function describe({ tabs, clients }, owner, { id, title = '', url, windowId, active }) {
  const holder = tabs.get(id)?.owner;
  return {
    tabId: id,
    title: title.slice(0, titleLength),
    url: safeUrl(url),
    windowId,
    ...(active && { active }),
    ...(holder === owner && { shared: true }),
    ...(holder && holder !== owner && { sharedWith: clients.get(holder) }),
  };
}

// The agent takes the tab directly. Only another agent's work in the same tab stands in the way.
export async function takeOpenTab(context, owner, { tabId }) {
  const { browser, tabs } = context;
  const held = tabs.get(tabId);
  assertNoOtherAgent(context, owner, held);
  const tab = await findTab(browser, tabId);
  const url = webUrl(tab.url);
  if (!url) throw new Error('That tab does not show a web page that AINSEP can use.');
  if (held?.owner !== owner) {
    const unchanged = () => tabs.get(tabId) === held;
    const request = { tabId, origin: url.origin, owner, panel: owner, transfer: Boolean(held) };
    if (!(await share(context, request, unchanged)))
      throw new Error('Another session took the tab at the same moment. List the open tabs again.');
    noteAgentStep(context, owner, { name: 'browser_request_tab', input: { tabId } });
  }
  context.requests.delete(owner);
  return {
    tabId,
    title: (tab.title ?? '').slice(0, titleLength),
    url: safeUrl(url.href),
    shared: true,
    ...(await wake(context, tab)),
  };
}

function assertNoOtherAgent({ clients }, owner, held) {
  if (!held?.agent || held.owner === owner) return;
  throw new BrowserToolError(
    `${clients.get(held.owner)} is using that tab. Choose another tab or open the page with browser_open.`,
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

// The browser unloads tabs that have not been used for a while, and an unloaded page has no document to read.
async function wake({ browser }, { id, discarded }) {
  if (!discarded) return {};
  await browser.reload(id);
  return {
    reloading: true,
    next: 'The browser had unloaded this page and is loading it again. Wait for it before acting.',
  };
}
