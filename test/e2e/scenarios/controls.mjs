import { fixtureTitle } from './fixtures.mjs';

const status = "document.querySelector('#connection-status')?.textContent";
const shareButton = '#requests button';
const reviewButtons = '#reviews button';
const screenshotPreview = "document.querySelector('#reviews img')?.naturalWidth > 0";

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
    'the Firefox companion profile field to become editable',
  );
  await panel.evaluate(`(() => {
    const input = document.querySelector('#companion-profile');
    input.focus();
    input.value = ${JSON.stringify(profile)};
  })()`);
  await panel.click('#save-companion-profile');
  await waitFor(
    () =>
      panel.evaluate(`browser.storage.local.get('ainsep-companion-profile')
        .then(settings => settings['ainsep-companion-profile'] === ${JSON.stringify(profile)})`),
    'the Firefox companion profile to be saved',
  );
}

export async function connectPanel(panel, { profile, waitFor }) {
  await waitFor(() => panel.evaluate("document.querySelector('#connect')?.disabled === false"), 'the sidebar to load');
  await panel.click('#settings-tab');
  await panel.click('#agent-settings > summary');
  if (profile) await saveProfile(panel, profile, waitFor);
  await panel.click('#connect');
  await waitFor(
    async () => {
      const state = await panel.evaluate(status);
      if (state !== 'Connected') throw new Error(`Companion status: ${state}`);
      return true;
    },
    'the native companion to connect',
    40_000,
  );
  await panel.click('#chat-tab');
}

export async function activateFixture(panel, url, waitFor) {
  await waitFor(
    () =>
      panel.evaluate(`(async () => {
        const { tabs } = globalThis.browser ?? globalThis.chrome;
        const fixture = (await tabs.query({})).find(tab => tab.url === ${JSON.stringify(url)});
        if (!fixture) return false;
        await tabs.update(fixture.id, { active: true });
        return true;
      })()`),
    'the fixture tab to become active',
  );
  await waitFor(
    () => panel.evaluate(`document.querySelector('#tab-title')?.textContent === ${JSON.stringify(fixtureTitle)}`),
    'the sidebar to identify the active fixture tab',
  );
}

export function panelControls(panel, waitFor) {
  function waitForShare() {
    return waitFor(
      () =>
        panel.evaluate(`(() => {
          const button = document.querySelector(${JSON.stringify(shareButton)});
          return Boolean(button?.textContent.includes('MCP session') && !button.disabled && button.getClientRects().length);
        })()`),
      'the panel tab-sharing request',
    );
  }
  async function approveShare() {
    await waitForShare();
    await panel.click(shareButton);
  }
  function waitForReview(description, preview, stop) {
    const heading = "document.querySelector('#reviews h2')?.textContent";
    const allow = `!document.querySelector('#reviews').hidden && [...document.querySelectorAll('${reviewButtons}')]
      .some(button => button.textContent === 'Allow once' && !button.disabled && button.getClientRects().length)`;
    const matches = `${heading}?.includes(${JSON.stringify(description)})`;
    return waitFor(
      // A stopped wait resolves instead of polling a panel the scenario no longer needs.
      () =>
        stop?.aborted
          ? 'stopped'
          : panel.evaluate(`${allow} && ${matches}${preview ? ` && ${screenshotPreview}` : ''}`),
      `the panel review for ${description}`,
    );
  }
  return {
    evaluate: panel.evaluate,
    click: panel.click,
    waitForShare,
    approveShare,
    waitForReview,
    allowOnce: () => panel.click(reviewButtons, { label: 'Allow once' }),
    deny: () => panel.click(reviewButtons, { label: 'Decline' }),
  };
}
