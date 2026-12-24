import { webUrl } from '../urls.js';

const summaries = {
  browser_snapshot: 'Inspected the page',
  browser_read_page: 'Read the page',
  browser_page_text: 'Read page text',
  browser_screenshot: 'Captured a screenshot',
  browser_scroll: 'Scrolled',
  browser_request_tab: 'Started using an open tab',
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

export function noteAgentStep({ tabs, agentSteps, onChange }, owner, request) {
  const state = tabs.get(request.input.tabId);
  if (!state?.agent || state.owner !== owner) return;
  if (!agentSteps.has(owner)) agentSteps.set(owner, []);
  agentSteps.get(owner).push(summary(state, request));
  onChange();
}

function clientState({ tabs, agentSteps }, id, label) {
  const shared = [...tabs].filter(([, state]) => state.owner === id);
  return {
    id,
    label,
    acting: shared.some(([, state]) => Boolean(state.acting)),
    tabs: shared.map(([tabId, { origin }]) => ({ tabId, origin })),
    steps: agentSteps.get(id) ?? [],
  };
}

export function agentFeed(context) {
  return [...context.clients].flatMap(([id, label]) =>
    id.startsWith('agent:') ? [clientState(context, id, label)] : [],
  );
}
