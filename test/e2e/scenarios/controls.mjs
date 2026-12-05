const status = "document.querySelector('#connection-status')?.textContent";
export function pointAt(selector, { label } = {}) {
  return `(() => {
    const controls = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const label = ${JSON.stringify(label)};
    const element = label === undefined ? controls[0] : controls.find(button => button.textContent === label);
    if (!element?.getClientRects().length || element.disabled) {
      throw new Error('No clickable element for ' + ${JSON.stringify(label ?? selector)});
    }
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const { left, top, width, height } = element.getBoundingClientRect();
    const x = Math.floor(left + width / 2);
    const y = Math.floor(top + height / 2);
    if (!element.contains(document.elementFromPoint(x, y))) {
      throw new Error('The pointer target is obscured: ' + ${JSON.stringify(label ?? selector)});
    }
    return { x, y };
  })()`;
}

async function saveProfile(panel, profile, waitFor) {
  await waitFor(
    () => panel.evaluate("document.querySelector('#save-companion-profile')?.disabled === false"),
    'the companion profile field to become editable',
  );
  await panel.evaluate(`(() => {
    const input = document.querySelector('#companion-profile');
    input.focus();
    input.value = ${JSON.stringify(profile)};
  })()`);
  await panel.click('#save-companion-profile');
  await waitFor(
    () =>
      panel.evaluate(`(globalThis.browser ?? globalThis.chrome).storage.local.get('ainsep-companion-profile')
        .then(settings => settings['ainsep-companion-profile'] === ${JSON.stringify(profile)})`),
    'the companion profile to be saved',
  );
}

export async function setNamedProfile(panel, { profile, waitFor }) {
  await waitFor(() => panel.evaluate("document.querySelector('#connect')?.disabled === false"), 'the sidebar to load');
  // Changing an alias deliberately opts out first and re-enables the connection after saving it.
  await panel.click('#connect', { label: 'Disconnect companion' });
  await panel.click('#settings-tab');
  await panel.click('#agent-settings > summary');
  await saveProfile(panel, profile, waitFor);
  await panel.click('#connect', { label: 'Connect companion' });
  await panel.click('#chat-tab');
}

export async function waitForConnectedPanel(panel, waitFor) {
  await waitFor(
    async () => {
      const state = await panel.evaluate(status);
      if (state !== 'Connected') throw new Error(`Companion status: ${state}`);
      return true;
    },
    'the native companion to connect',
    40_000,
  );
}

export function observeConnection(panel) {
  return panel.evaluate(`(() => {
    const status = document.querySelector('#connection-status');
    const states = [status.textContent];
    window.fixtureConnectionStates = states;
    const observer = new MutationObserver(() => {
      const next = status.textContent;
      if (next !== states.at(-1)) states.push(next);
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    return states[0];
  })()`);
}
