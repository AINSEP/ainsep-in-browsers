import { createSidebarTranslator } from '../sidebar-language.js';
import { webUrl } from '../urls.js';

const english = createSidebarTranslator('en');

const summaries = {
  browser_snapshot: 'stepInspect',
  browser_read_page: 'stepRead',
  browser_page_text: 'stepReadText',
  browser_screenshot: 'stepScreenshot',
  browser_scroll: 'stepScroll',
  browser_request_tab: 'stepUseOpenTab',
};

function summary(state, { name, input }) {
  if (name === 'browser_click') {
    const label = state.refs.get(input.ref)?.label ?? input.selector;
    return label ? { key: 'stepClickNamed', values: { label } } : { key: 'stepClick' };
  }
  if (name === 'browser_open' || name === 'browser_navigate') {
    const site = webUrl(input.url)?.hostname;
    return site ? { key: 'stepOpenSite', values: { site } } : { key: 'stepOpenPage' };
  }
  if (Object.hasOwn(summaries, name)) return { key: summaries[name] };
  return { key: 'stepTool', values: { tool: name.replace('browser_', '').replaceAll('_', ' ') } };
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
  const copy = agentSteps.get(id) ?? [];
  return {
    id,
    label,
    acting: shared.some(([, state]) => Boolean(state.acting)),
    tabs: shared.map(([tabId, { origin }]) => ({ tabId, origin })),
    steps: copy.map(({ key, values }) => english.text(key, values)),
    ...(copy.length && { stepCopy: copy }),
  };
}

export function agentFeed(context) {
  return [...context.clients].flatMap(([id, label]) =>
    id.startsWith('agent:') ? [clientState(context, id, label)] : [],
  );
}
