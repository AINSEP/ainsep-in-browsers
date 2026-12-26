import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';
import { panelRequest } from '../../panel-request.mjs';

const prompt = 'Read the fixture heading';
const answer = 'I read the fixture heading.';

async function roundTrip({ panel, mcp, openFixture, fixture, waitFor }) {
  const { tabId } = await openFixture();
  await mcp.call('browser_tab', { action: 'focus', tabId });
  await waitFor(
    () => panel.evaluate("!document.getElementById('pane-agents').hidden"),
    'the Agents view to open by default',
  );
  // Start the poll first to exercise delivery without waiting for its timeout.
  const inbox = assertOutcome(mcp, { name: 'browser_chat_inbox', args: { waitMs: 10_000 } }, ({ messages }) => {
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], { id: messages[0].id, text: prompt, tabId, url: fixture.url('/') });
    assert.match(messages[0].id, /^[a-f0-9-]{36}$/u);
  });
  await panelRequest(panel.evaluate, 'agent-chat', { prompt });
  const { messages } = await inbox;
  await mcp.call('browser_snapshot', { tabId });
  await panel.evaluate("document.getElementById('agents-tab').click()");
  await waitFor(
    () =>
      panel.evaluate(
        "[...document.querySelectorAll('.agent-steps')].some(group => group.textContent.includes('Inspected the page'))",
      ),
    'an MCP step in Agents before the reply',
  );
  await panel.evaluate("document.getElementById('chat-tab').click()");
  await assertOutcome(
    mcp,
    { name: 'browser_chat_reply', args: { messageId: messages[0].id, text: answer } },
    async (result) => {
      assert.deepEqual(result, { posted: true });
      await waitFor(
        () =>
          panelRequest(panel.evaluate, 'state').then(({ chat, agents }) =>
            chat?.messages.some(
              ({ role, text, agentColor }) =>
                role === 'assistant' && text === answer && agentColor === agents[0]?.color,
            ),
          ),
        'the MCP reply in the originating window transcript',
      );
    },
  );
  assert.match(await panel.evaluate("document.querySelector('.agent-card h3').textContent"), /AINSEP agent scenarios/u);
  assert.equal(
    await panel.evaluate(`document.getElementById('prompt').disabled
      && document.getElementById('prompt').placeholder === 'Add an API key to chat'
      && !document.getElementById('messages').textContent`),
    true,
  );
  assert.deepEqual(await mcp.call('browser_chat_inbox', { waitMs: 0 }), { messages: [] });
}

async function verifyReplyTile({ panel, fixture, waitFor }) {
  await panelRequest(panel.evaluate, 'key-save', {
    name: 'Fixture',
    provider: 'openai',
    endpoint: fixture.url('/mock-model'),
    model: 'fixture',
    key: 'fixture-key',
  });
  await waitFor(
    () =>
      panel.evaluate(`(() => {
    const card = document.querySelector('.agent-card');
    const label = document.querySelector('#messages .agent-label');
    if (!card || !label) return false;
    const icon = label.querySelector('.agent-avatar');
    return label.textContent === card.querySelector('h3').textContent && label.dataset.color === card.dataset.color &&
      icon?.getAttribute('aria-hidden') === 'true' && icon.querySelector('use').getAttribute('href').endsWith('#agents');
  })()`),
    'the rendered reply label to match the agent card',
  );
}

async function delayedClick({ mcp, openFixture, fixture, panel, waitFor }) {
  const { tabId } = await openFixture('/delayed-link');
  await mcp.call('browser_tab', { action: 'focus', tabId });
  const receipt = await mcp.call('browser_click', { tabId, selector: '#delayed-link' });
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.navigated, true);
  assert.equal(receipt.url, fixture.url('/next'));
  await waitFor(
    () =>
      panel.evaluate("document.querySelector('.agent-steps')?.textContent.includes('Clicked “Open the next fixture”')"),
    'the labeled link click in Agents',
  );
}

export const sidebarAgentChat = {
  id: 'sidebar-agent-chat',
  title: 'Keep MCP inbox and replies working with Chat disabled and show live browser steps',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  fakeKeychain: true,
  async run(session) {
    await roundTrip(session);
    await verifyReplyTile(session);
  },
};

function sendFromCard({ panel, waitFor }, { tabId, mode }) {
  const card = `document.querySelector('[data-focus-item="${tabId}"]')?.closest('.agent-card')`;
  const button = `${card}?.querySelector('[data-agent-send="${mode}"]')`;
  return waitFor(() => panel.evaluate(`Boolean(${button})`), `the recipient’s ${mode} control`).then(() =>
    panel.evaluate(`${button}.click()`),
  );
}

async function chooseFixtureText(page) {
  await page.evaluate(`(() => {
    const child = document.querySelector('#share-frame').contentDocument;
    const range = child.createRange();
    range.selectNodeContents(child.querySelector('#share-text'));
    const selection = child.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  })()`);
}

async function receivePageContent(context, { peer, page, tabId }) {
  const { mcp, fixture, waitFor } = context;
  const match =
    (kind, text) =>
    ({ messages }) => {
      assert.equal(messages.length, 1);
      const [message] = messages;
      assert.equal(message.kind, kind);
      assert.equal(message.text, text);
      assert.equal(message.tabId, tabId);
      assert.equal(message.url, fixture.url('/send-to-agent-frame'));
      assert.equal(message.untrustedPageContent, true);
      assert.ok(message.frameId > 0);
    };
  const args = { waitMs: 10_000 };
  const inbox = (verify) => assertOutcome(peer, { name: 'browser_chat_inbox', args }, verify);
  const unrelated = mcp.call('browser_chat_inbox', { waitMs: 2_000 });
  const selection = inbox(match('selection', 'Quarterly report\nCard: [masked]'));
  await chooseFixtureText(page);
  await sendFromCard(context, { tabId, mode: 'send-selection' });
  await selection;
  await peer.call('browser_snapshot', { tabId });
  const picked = inbox(match('element', 'Download report'));
  await sendFromCard(context, { tabId, mode: 'pick-element' });
  await waitFor(
    () =>
      page.evaluate(
        `Boolean(document.querySelector('#share-frame').contentDocument.querySelector('[data-ainsep-page-picker]'))`,
      ),
    'the picker to arm in the fixture frame',
  );
  await page.click('#share-frame');
  const { element } = (await picked).messages[0];
  assert.equal(element.role, 'button');
  assert.equal(element.label, 'Download report');
  assert.ok(element.ref, 'the receiving agent holds the exact frame ref');
  assert.deepEqual(await unrelated, { messages: [] });
  assert.deepEqual(await mcp.call('browser_chat_inbox', { waitMs: 0 }), { messages: [] });
}

export const sidebarPageSharing = {
  id: 'sidebar-page-sharing',
  title: 'Send masked selection and a picked iframe element only to the second agent',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(context) {
    const { mcp, openMcp, openFixture, note } = context;
    const { tabId, page } = await openFixture('/send-to-agent');
    await mcp.call('browser_release_tab', { tabId });
    const peer = await openMcp();
    peer.evidence = mcp.evidence;
    await peer.call('browser_request_tab', { tabId });
    await peer.call('browser_tab', { action: 'focus', tabId });
    await receivePageContent(context, { peer, page, tabId });
    note(
      'The second agent received a masked iframe selection and a valid iframe element ref. The first received neither.',
    );
  },
};

export const clickNavigation = {
  id: 'click-navigation-receipt',
  title: 'Report a link navigation that commits after the click',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run: delayedClick,
};

async function readPagePicture({ mcp }, { fileId, mimeType }) {
  await assertOutcome(mcp, { name: 'browser_artifact', args: { action: 'read', fileId }, raw: true }, ({ content }) => {
    const image = content.find(({ type }) => type === 'image');
    assert.equal(image?.mimeType, mimeType);
    assert.ok(image.data.length > 0);
  });
}

async function openProtectedTab({ panel, waitFor }, url) {
  const api = '(globalThis.browser ?? globalThis.chrome)';
  const tab = await panel.evaluate(`${api}.tabs.create({ active: true, url: ${JSON.stringify(url)} }).then(
    ({ id }) => ({ id }), (error) => ({ error: error.message }))`);
  if (tab.id) {
    await waitFor(
      () => panel.evaluate(`${api}.tabs.get(${tab.id}).then(({ active, status }) => active && status === 'complete')`),
      'the protected tab to load',
    );
  }
  return tab;
}

async function requestProtectedPicture({ mcp, panel, waitFor }) {
  const owner = await waitFor(
    () => panelRequest(panel.evaluate, 'state').then(({ agents }) => agents[0]?.id),
    'the connected agent to appear in the sidebar',
  );
  // The headless sidebar is an extension page without a browser-toolbar gesture.
  const picture = await panelRequest(panel.evaluate, 'send-page-picture', { owner }).catch((error) => ({
    error: error.message.replace(/^Error: /u, ''), // Chrome's evaluation bridge includes the Error prefix.
  }));
  const { messages } = await mcp.call('browser_chat_inbox', { waitMs: 0 });
  return { error: picture.error, messages };
}

export const chromeProtectedPicture = {
  id: 'chrome-protected-picture',
  title: 'Refuse capture of Chrome Settings without a browser gesture',
  browsers: ['chrome'],
  dpr: [1],
  async run(context) {
    await context.openFixture();
    assert.ok((await openProtectedTab(context, 'chrome://settings/')).id);
    const { error, messages } = await requestProtectedPicture(context);
    assert.equal(error, 'pagePictureUseMenu');
    assert.deepEqual(messages, []);
  },
};

export const firefoxProtectedPicture = {
  id: 'firefox-protected-picture',
  title: 'Report Firefox’s capture permission and disclose an unmasked Add-ons picture if available',
  browsers: ['firefox'],
  dpr: [1],
  async run(context) {
    await context.openFixture();
    const tab = await openProtectedTab(context, 'about:addons');
    if (tab.error) {
      assert.match(tab.error, /about:addons/u); // Firefox names the protected URL it refused to open.
      context.note('Firefox declined to open the Add-ons tab through the extension API.');
      return;
    }
    const { error, messages } = await requestProtectedPicture(context);
    if (error) {
      assert.equal(error, 'pagePictureUseMenu');
      assert.deepEqual(messages, []);
      context.note('Firefox opened the Add-ons tab and declined to capture it without a browser gesture.');
      return;
    }
    assert.equal(messages.length, 1);
    assert.equal(messages[0].kind, 'picture');
    assert.equal(messages[0].tabId, tab.id);
    assert.equal(messages[0].masked, false);
    assert.match(messages[0].text, /unmasked/u);
    await readPagePicture(context, messages[0].file);
    context.note('Firefox captured the Add-ons tab and labeled the received picture as unmasked.');
  },
};

export const sidebarPagePicture = {
  id: 'sidebar-page-picture',
  title: 'Send a masked picture of a shared web page as a readable file',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(context) {
    const { mcp, openFixture, note } = context;
    const { tabId } = await openFixture('/next');
    await mcp.call('browser_tab', { action: 'focus', tabId });
    await sendFromCard(context, { tabId, mode: 'send-page-picture' });
    const receipt = await assertOutcome(
      mcp,
      { name: 'browser_chat_inbox', args: { waitMs: 10_000 } },
      ({ messages }) => {
        assert.equal(messages.length, 1);
        const [message] = messages;
        assert.equal(message.kind, 'picture');
        assert.equal(message.tabId, tabId);
        assert.equal(message.masked, true);
        assert.equal(message.untrustedPageContent, true);
        assert.ok(message.file.fileId);
      },
    );
    await readPagePicture(context, receipt.messages[0].file);
    note('The sidebar sent a masked picture. The chosen agent read the image through its artifact receipt.');
  },
};

export const sidebarSiteIcons = {
  id: 'sidebar-site-icons',
  title: 'Show the site’s browser-provided icon and preserve a decorative fallback',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ openFixture, panel, browser, waitFor, note }) {
    const { tabId } = await openFixture('/site-icon');
    const image = `document.querySelector('[data-focus-item="${tabId}"] img')`;
    const icon = await waitFor(
      () =>
        panel.evaluate(`(() => {
      const icon = ${image};
      return icon && !icon.hidden && icon.naturalWidth > 0 && {
        source: icon.getAttribute('src'), alt: icon.alt, hidden: icon.getAttribute('aria-hidden'),
      };
    })()`),
      'the site icon to load',
    );
    assert.equal(icon.alt, '');
    assert.equal(icon.hidden, 'true');
    if (browser === 'chrome') assert.equal(new URL(icon.source).pathname, '/_favicon/');
    else assert.match(icon.source, /^data:image\//u);
    const { tabId: noIcon } = await openFixture('/next');
    await waitFor(
      () =>
        panel.evaluate(`(() => {
      const button = document.querySelector('[data-focus-item="${noIcon}"] .agent-tab');
      const fallback = button?.querySelector('svg[aria-hidden="true"]');
      return Boolean(fallback && !fallback.hasAttribute('hidden'));
    })()`),
      'a neutral decorative icon for a tab with no favicon',
    );
    note(
      'The sidebar used the browser icon for the fixture and a decorative neutral icon where no favicon was available.',
    );
  },
};
