function clientLabel(document, agent) {
  const label = document.createElement('span');
  label.className = 'agent-label';
  label.textContent = agent;
  return label;
}

function appendStep(messages, document, { agent, text }) {
  let group = messages.lastElementChild;
  if (group?.getAttribute('data-steps') !== agent) {
    group = document.createElement('div');
    group.className = 'agent-steps';
    group.setAttribute('data-steps', agent);
    group.append(clientLabel(document, agent), document.createElement('ul'));
    messages.append(group);
  }
  const step = document.createElement('li');
  step.textContent = text;
  group.lastElementChild.append(step);
}

export function appendChatEntry(messages, document, { role, text, agent }) {
  if (role === 'step') return appendStep(messages, document, { agent, text });
  const entry = document.createElement('div');
  entry.className = 'message';
  entry.dataset.role = role;
  if (agent) entry.append(clientLabel(document, agent));
  entry.append(text);
  messages.append(entry);
}
