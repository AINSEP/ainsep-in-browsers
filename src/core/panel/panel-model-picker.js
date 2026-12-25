// The composer's choice of who answers: one of the saved keys.
import { panelLanguage, t } from './panel-copy.js';
import { prependIcon } from './panel-icons.js';

const usable = (picker) => picker.entries.filter(({ ready }) => ready);

// A removed or unusable choice falls back to the default key, then to the first usable one.
function selected(picker) {
  if (picker.choice === 'agent') return undefined;
  const ready = usable(picker);
  const find = (wanted) => ready.find(({ id }) => id === wanted);
  return find(picker.choice) ?? find(picker.defaultId) ?? ready[0];
}

function keyButton(picker, { id, name, model }) {
  const button = picker.document.createElement('button');
  button.type = 'button';
  button.dataset.keyId = id;
  const caption = picker.document.createElement('span');
  caption.textContent = `${name} · ${model}`;
  button.append(caption);
  prependIcon(button, 'key');
  button.addEventListener('click', () => picker.choose(id));
  return button;
}

function renderChoices(picker) {
  const ready = usable(picker);
  // Choosing must not rebuild the list, or the menu loses the pressed button before it can close.
  const drawn = JSON.stringify([panelLanguage(), ready.map(({ id, name, model }) => [id, name, model])]);
  const list = picker.$('model-keys');
  if (drawn !== picker.drawn) list.replaceChildren(...ready.map((entry) => keyButton(picker, entry)));
  picker.drawn = drawn;
  return [...list.children];
}

function render(picker) {
  const current = selected(picker);
  const agent = picker.choice === 'agent';
  for (const button of renderChoices(picker))
    button.setAttribute('aria-pressed', String(button.getAttribute('data-key-id') === current?.id));
  picker.$('choose-agent').setAttribute('aria-pressed', String(agent));
  const name = agent ? t('connectedAgentMcp') : (current?.name ?? t('chooseModel'));
  picker.$('model-label').textContent = name;
}

export function bindModelPicker({ $, document, focus }) {
  const picker = { $, document, entries: [], defaultId: undefined, choice: undefined, drawn: '' };
  picker.choose = (choice) => {
    picker.choice = choice;
    render(picker);
    focus();
  };
  $('choose-agent').addEventListener('click', () => picker.choose('agent'));
  return {
    render({ entries, defaultId }) {
      Object.assign(picker, { entries, defaultId });
      render(picker);
    },
    prefer(keyId) {
      picker.choice = keyId;
    },
    available: () => usable(picker).length > 0,
    agent: () => picker.choice === 'agent',
    keyId: () => selected(picker)?.id,
  };
}
