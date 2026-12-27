import { setPanelText, t } from './panel-copy.js';
import { rememberCardFocus } from './panel-focus.js';
import { prependIcon, setIcon } from './panel-icons.js';

function listItem(document, text) {
  const item = document.createElement('li');
  item.textContent = text;
  return item;
}

function createCard(template, id, { stop, follow, focusTab, sendPage }) {
  const card = template.content.firstElementChild.cloneNode(true);
  const stopButton = card.querySelector('.stop');
  stopButton.addEventListener('click', () => stop(id));
  const followButton = card.querySelector('.agent-follow');
  followButton.addEventListener('click', () => follow(id, followButton.getAttribute('aria-pressed') !== 'true'));
  const sendButtons = card.querySelectorAll('[data-agent-send]');
  for (const button of sendButtons) {
    button.addEventListener('click', () => sendPage(button.getAttribute('data-agent-send'), id));
  }
  const name = card.querySelector('h3');
  name.tabIndex = -1;
  return {
    card,
    focusTab,
    name,
    stop: stopButton,
    follow: followButton,
    sendButtons,
    tabs: card.querySelector('.agent-tabs'),
    empty: card.querySelector('.agent-no-tabs'),
    steps: card.querySelector('.agent-steps'),
    status: card.querySelector('.agent-status'),
  };
}

function sharedTab(document, { origin, tabId }, focusTab) {
  const item = document.createElement('li');
  item.dataset.focusItem = String(tabId);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'quiet agent-tab';
  button.dataset.focusControl = 'tab';
  button.onclick = () => focusTab(tabId);
  const site = document.createElement('span');
  site.className = 'agent-tab-site';
  site.textContent = origin;
  const number = document.createElement('span');
  number.className = 'agent-tab-number';
  number.textContent = t('historyTabs', { count: 1, tabs: String(tabId) });
  button.setAttribute('aria-label', t('agentTab', { origin, tab: String(tabId) }));
  button.append(site, number);
  prependIcon(button, 'tab');
  item.append(button);
  return item;
}

function setSiteIcon(button, icon) {
  const previous = button.querySelector('.agent-site-icon');
  if (previous?.getAttribute('src') === icon) return;
  previous?.remove();
  const fallback = button.querySelector('svg');
  fallback.removeAttribute('hidden');
  if (!icon) return;
  const image = button.ownerDocument.createElement('img');
  image.className = 'agent-site-icon panel-icon';
  image.alt = '';
  image.setAttribute('aria-hidden', 'true');
  image.hidden = true;
  image.onload = () => {
    if (!button.contains(image)) return;
    image.hidden = false;
    fallback.setAttribute('hidden', '');
  };
  image.onerror = () => {
    if (!button.contains(image)) return;
    image.hidden = true;
    fallback.removeAttribute('hidden');
  };
  button.prepend(image);
  image.src = icon;
}

function updateTabIcons(list, tabs) {
  for (const [index, { icon }] of tabs.entries()) setSiteIcon(list.children[index].firstElementChild, icon);
}

// An outline button offers to follow. Filled with a tick, it says the sidebar already does.
function updateFollow(button, { following, label }) {
  button.setAttribute('aria-pressed', String(Boolean(following)));
  button.setAttribute('aria-label', t('followAgent', { agent: label }));
  button.classList.toggle('primary', Boolean(following));
  button.classList.toggle('quiet', !following);
  setIcon(button, following ? 'check' : 'eye');
  setPanelText(button, following ? 'following' : 'follow');
}

function updateCard(document, card, { agent, waiting }) {
  card.name.textContent = agent.label;
  card.card.dataset.color = agent.color ?? 'accent';
  card.stop.setAttribute('aria-label', t('stopAgent', { agent: agent.label }));
  // Stop shows no words, and these cards are built after the shared header tooltip is bound.
  card.stop.title = card.stop.getAttribute('aria-label');
  updateFollow(card.follow, agent);
  for (const button of card.sendButtons) {
    button.setAttribute('aria-label', t(button.getAttribute('data-send-label'), { agent: agent.label }));
  }
  const state = waiting ? 'waiting' : agent.acting ? 'working' : 'idle';
  const captions = { waiting: 'agentWaiting', working: 'agentWorking', idle: 'agentIdle' };
  setPanelText(card.status, captions[state]);
  card.status.dataset.working = String(state === 'working');
  card.empty.hidden = Boolean(agent.tabs.length);
  const shared = agent.tabs.map(({ origin, tabId }) => t('agentTab', { origin, tab: String(tabId) }));
  if (shared.join('\n') !== card.shared) {
    const restore = rememberCardFocus(card.tabs, card.name);
    card.tabs.replaceChildren(...agent.tabs.map((tab) => sharedTab(document, tab, card.focusTab)));
    restore();
    card.shared = shared.join('\n');
  }
  updateTabIcons(card.tabs, agent.tabs);
  const steps = agent.steps.map((step) => (typeof step === 'string' ? step : t(step.key, step.values)));
  // Stop can clear a still-connected client's feed between polls.
  if ([...card.steps.children].some((item, index) => item.textContent !== steps[index])) card.steps.replaceChildren();
  for (const step of steps.slice(card.steps.childElementCount)) card.steps.append(listItem(document, step));
}

export function bindAgentFeed($, document, actions) {
  const cards = new Map();
  return (agents = [], handoffs = []) => {
    const waitingTabs = new Set(handoffs.map(({ tabId }) => tabId));
    const waiting = new Set(
      agents.filter(({ tabs }) => tabs.some(({ tabId }) => waitingTabs.has(tabId))).map(({ id }) => id),
    );
    const live = new Set(agents.map(({ id }) => id));
    for (const [id, card] of cards) {
      if (live.has(id)) continue;
      if (card.card.contains(document.activeElement)) $('agents-heading').focus();
      card.card.remove();
      cards.delete(id);
    }
    for (const agent of agents) {
      if (!cards.has(agent.id)) {
        const card = createCard($('agent-template'), agent.id, actions);
        cards.set(agent.id, card);
        $('agent-feed').append(card.card);
      }
      updateCard(document, cards.get(agent.id), { agent, waiting: waiting.has(agent.id) });
    }
    $('agents-empty').hidden = Boolean(agents.length);
    const working = agents.filter(({ id, acting }) => acting && !waiting.has(id)).length;
    $('agents-active').hidden = !working;
    $('agents-working').hidden = !working;
    setPanelText($('agents-working'), 'workingAgents', { count: working });
    $('agents-waiting').hidden = !waiting.size;
    $('agents-resume-note').hidden = !waiting.size;
    setPanelText($('agents-waiting'), 'waitingAgents', { count: waiting.size });
  };
}

export function renderStopButton(button, running = {}) {
  button.hidden = !Object.values(running).some(Boolean);
}
