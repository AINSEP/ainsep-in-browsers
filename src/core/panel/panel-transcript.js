function clientLabel(document, agent) {
  const label = document.createElement('span');
  label.className = 'agent-label';
  label.textContent = agent;
  return label;
}

export function appendChatEntry(messages, document, { role, text, agent }) {
  const entry = document.createElement('div');
  entry.className = 'message';
  entry.dataset.role = role;
  if (agent) entry.append(clientLabel(document, agent));
  entry.append(text);
  messages.append(entry);
}
