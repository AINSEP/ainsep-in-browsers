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
  await panel.click('#more');
  await panel.click('#settings-tab');
  await panel.click('#connect', { label: 'Disconnect companion' });
  await saveProfile(panel, profile, waitFor);
  await panel.click('#connect', { label: 'Connect companion' });
  await panel.click('#back-main');
}

export async function waitForConnectedPanel(panel, waitFor) {
  try {
    await waitFor(
      async () => {
        const state = await panel.evaluate(status);
        if (state !== 'Connected') throw new Error(`Companion status: ${state}`);
        return true;
      },
      'the native companion to connect',
      40_000,
    );
  } catch (error) {
    const report = await connectionReport(panel).catch((failure) => `unavailable (${failure.message})`);
    throw new Error(`${error.message} Connection report: ${report}`, { cause: error });
  }
}

// "Disconnected" follows both a deliberate disconnect and a failed handshake. The saved setting, the pending retry
// alarm and the order of clicks and status changes tell them apart.
async function connectionReport(panel) {
  const report = await panel.evaluate(`(async () => {
    const api = globalThis.browser ?? globalThis.chrome;
    const settings = await api.storage.local.get('ainsep-companion-enabled');
    return {
      enabled: settings['ainsep-companion-enabled'] ?? 'unset',
      button: document.querySelector('#connect').textContent,
      alarms: (await api.alarms.getAll()).map(({ name }) => name),
      events: window.fixtureConnection?.events,
    };
  })()`);
  return JSON.stringify(report);
}

// Records every status, button label and click in the panel, and returns the current status.
export function observeConnection(panel) {
  return panel.evaluate(`(() => {
    const status = document.querySelector('#connection-status');
    const button = document.querySelector('#connect');
    const states = [status.textContent];
    const started = performance.now();
    const events = [];
    const record = (event) => events.push(Math.round(performance.now() - started) + ' ms ' + event);
    window.fixtureConnection = { states, events };
    record(states[0]);
    const watch = (element, changed) => {
      let last = element.textContent;
      new MutationObserver(() => {
        if (element.textContent === last) return;
        last = element.textContent;
        changed(last);
      }).observe(element, { childList: true, characterData: true, subtree: true });
    };
    watch(status, (next) => { states.push(next); record(next); });
    watch(button, (next) => record('button: ' + next));
    document.addEventListener('click', ({ target, clientX, clientY }) => {
      record('click ' + (target.id || target.localName) + ' at ' + clientX + ',' + clientY);
    }, true);
    return states[0];
  })()`);
}
