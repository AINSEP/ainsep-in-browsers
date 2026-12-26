import { prependIcon } from './panel-icons.js';

function clientLabel(document, agent, color = 'accent') {
  const label = document.createElement('span');
  label.className = 'agent-label';
  label.dataset.color = color;
  const tile = document.createElement('span');
  tile.className = 'agent-avatar';
  tile.setAttribute('aria-hidden', 'true');
  prependIcon(tile, 'agents');
  label.append(tile, agent);
  return label;
}

export function appendChatEntry(messages, document, { role, text, agent, agentColor }) {
  const entry = document.createElement('div');
  entry.className = 'message';
  entry.dataset.role = role;
  if (agent) entry.append(clientLabel(document, agent, agentColor));
  entry.append(text);
  messages.append(entry);
}
