import { toolStepKey } from '../tool-steps.js';
import { webUrl } from '../urls.js';

// The page names a masked field with this fixed English text, so the sidebar uses its own phrase instead.
const maskedLabel = 'Sensitive field';

// A phrase that names the target of a step, when the call says what it was.
function detail(state, { name, input }) {
  if (name === 'browser_click') {
    const label = state.refs.get(input.ref)?.label ?? input.selector;
    if (label === maskedLabel) return { key: 'stepClickSensitive' };
    return label ? { key: 'stepClickNamed', values: { label } } : undefined;
  }
  if (name !== 'browser_open' && name !== 'browser_navigate') return undefined;
  const site = webUrl(input.url)?.hostname;
  return site ? { key: 'stepOpenSite', values: { site } } : undefined;
}

export function noteAgentStep({ tabs, agentSteps, onChange }, owner, request) {
  const state = tabs.get(request.input.tabId);
  if (!state?.agent || state.owner !== owner) return;
  if (!agentSteps.has(owner)) agentSteps.set(owner, []);
  agentSteps.get(owner).push(detail(state, request) ?? { key: toolStepKey(request.name) });
  onChange();
}

function agentTab(browser, [tabId, { origin, tab }]) {
  const icon = browser.tabIcon?.(tab);
  return { tabId, origin, ...(icon && { icon }) };
}

function clientState({ tabs, agentSteps, agentColors, follow, browser }, id, label) {
  const shared = [...tabs].filter(([, state]) => state.owner === id);
  return {
    id,
    label,
    color: agentColors.get(id),
    acting: shared.some(([, state]) => Boolean(state.acting)),
    following: follow.owner === id,
    tabs: shared.map((entry) => agentTab(browser, entry)),
    steps: agentSteps.get(id) ?? [],
  };
}

export function agentFeed(context) {
  return [...context.clients].flatMap(([id, label]) =>
    id.startsWith('agent:') ? [clientState(context, id, label)] : [],
  );
}

export function assignAgentColor(colors, owner) {
  // Reuse an available color before giving two connected agents the same tile.
  const palette = ['accent', 'amber', 'green'];
  const current = [...colors.values()];
  const uses = (color) => current.filter((value) => value === color).length;
  const choice = palette.reduce((best, color) => (uses(color) < uses(best) ? color : best));
  colors.set(owner, choice);
}
