import { setPanelText, t } from './panel-copy.js';
import { prependIcon } from './panel-icons.js';

function listItem(document, text) {
  const item = document.createElement('li');
  item.textContent = text;
  return item;
}

function createCard(template, id, stop) {
  const card = template.content.firstElementChild.cloneNode(true);
  card.querySelector('button').addEventListener('click', () => stop(id));
  return {
    card,
    name: card.querySelector('h3'),
    stop: card.querySelector('button'),
    tabs: card.querySelector('.agent-tabs'),
    empty: card.querySelector('.agent-no-tabs'),
    steps: card.querySelector('.agent-steps'),
    status: card.querySelector('.agent-status'),
  };
}

function updateCard(document, card, agent) {
  card.name.textContent = agent.label;
  card.stop.setAttribute('aria-label', t('stopAgent', { agent: agent.label }));
  setPanelText(card.status, agent.acting ? 'agentWorking' : 'agentIdle');
  card.status.dataset.working = String(agent.acting);
  card.empty.hidden = Boolean(agent.tabs.length);
  const shared = agent.tabs.map(({ origin, tabId }) => t('agentTab', { origin, tab: String(tabId) }));
  if (shared.join('\n') !== card.shared) {
    card.tabs.replaceChildren(
      ...shared.map((line) => {
        const item = listItem(document, line);
        prependIcon(item, 'tab');
        return item;
      }),
    );
    card.shared = shared.join('\n');
  }
  const steps = agent.steps.map((step) => (typeof step === 'string' ? step : t(step.key, step.values)));
  // Stop can clear a still-connected client's feed between polls.
  if ([...card.steps.children].some((item, index) => item.textContent !== steps[index])) card.steps.replaceChildren();
  for (const step of steps.slice(card.steps.childElementCount)) card.steps.append(listItem(document, step));
}

export function bindAgentFeed($, document, stop) {
  const cards = new Map();
  return (agents = []) => {
    const live = new Set(agents.map(({ id }) => id));
    for (const [id, card] of cards) {
      if (live.has(id)) continue;
      card.card.remove();
      cards.delete(id);
    }
    for (const agent of agents) {
      if (!cards.has(agent.id)) {
        const card = createCard($('agent-template'), agent.id, stop);
        cards.set(agent.id, card);
        $('agent-feed').append(card.card);
      }
      updateCard(document, cards.get(agent.id), agent);
    }
    $('agents-empty').hidden = Boolean(agents.length);
    const working = agents.filter(({ acting }) => acting).length;
    $('agents-active').hidden = !working;
    $('agents-working').hidden = !working;
    setPanelText($('agents-working'), 'workingAgents', { count: working });
  };
}

export function renderStopButton(button, running = {}) {
  button.hidden = !Object.values(running).some(Boolean);
}
