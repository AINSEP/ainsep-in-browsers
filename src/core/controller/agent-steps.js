import { webUrl } from '../urls.js';

const summaries = {
  browser_snapshot: 'Inspected the page',
  browser_read_page: 'Read the page',
  browser_page_text: 'Read page text',
  browser_screenshot: 'Captured a screenshot',
  browser_scroll: 'Scrolled',
  browser_open: 'Opened',
  browser_navigate: 'Opened',
  browser_click: 'Clicked',
};

function summary(state, { name, input }) {
  const verb = summaries[name];
  if (name === 'browser_click') {
    const label = state.refs.get(input.ref)?.label ?? input.selector;
    return label ? `Clicked “${label}”` : 'Clicked an element';
  }
  if (name === 'browser_open' || name === 'browser_navigate') {
    return `Opened ${webUrl(input.url)?.hostname ?? 'a page'}`;
  }
  return verb ?? name.replace('browser_', '').replaceAll('_', ' ');
}

export function noteAgentStep({ tabs, clients, agentChat }, owner, request) {
  if (!agentChat) return;
  const state = tabs.get(request.input.tabId);
  if (!state?.agent || state.owner !== owner || state.windowId === undefined) return;
  const text = summary(state, request);
  // A transcript storage failure must not prevent a browser tool from running.
  void agentChat.step(state.windowId, { agent: clients.get(owner), text }).catch(() => {});
}
