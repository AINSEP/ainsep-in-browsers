import { companionNotInstalled } from '../native-retry.js';

let requestButtons;
let approvalCards;
let handoffCards;

export function readElements($) {
  return {
    stop: $('stop'),
    badge: $('tab-badge'),
    title: $('tab-title'),
    origin: $('tab-origin'),
    share: $('share'),
    release: $('release'),
    inspect: $('inspect'),
    outline: $('page-outline'),
    chatShare: $('chat-share'),
    requests: $('requests'),
    reviews: $('reviews'),
    activity: $('activity'),
    notice: $('notice'),
    connect: $('connect'),
    status: $('connection-status'),
    light: $('connection-light'),
    messages: $('messages'),
    chatStatus: $('chat-status'),
    send: $('send'),
    clear: $('clear'),
    prompt: $('prompt'),
    provider: $('provider'),
    model: $('model'),
    key: $('key'),
    endpoint: $('endpoint'),
  };
}

export function selectPane(selected, tabs, $) {
  for (const tab of tabs) {
    tab.setAttribute('aria-selected', String(tab === selected));
    tab.tabIndex = tab === selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = tab !== selected;
  }
}

export function bindPanelTabs(tabs, switchPane) {
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => switchPane(tab));
    tab.addEventListener('keydown', (event) => {
      const target = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (!Number.isInteger(target)) return;
      event.preventDefault();
      switchPane(tabs[target]);
      tabs[target].focus();
    });
  }
}

function renderActiveHeading(elements, active, paused) {
  elements.title.textContent = active?.title ?? 'Open a web page to share it.';
  elements.origin.textContent = active?.origin ?? '';
  elements.badge.textContent = active?.ownerLabel ?? (paused ? 'Stopped' : 'Unshared');
}

function renderShareControls(elements, active, own) {
  elements.share.disabled = !active || own;
  elements.share.textContent = active?.owner ? 'Transfer to sidebar' : 'Share with sidebar';
  elements.chatShare.disabled = !active || own;
  elements.chatShare.textContent = own ? 'Tab shared' : active?.owner ? 'Transfer to chat' : 'Share tab';
  elements.chatShare.title = active?.title ?? 'Open a web page to share it.';
  elements.inspect.disabled = !own;
}

function renderAttachments($, active) {
  $('attach').hidden = !active?.owner;
  $('attachments').hidden = !active?.attachments.length;
  $('attachment-names').textContent = active?.attachments.join(', ') ?? '';
}

function renderShareRequests(active, requests, { $, button, elements, share }) {
  $('share-request').hidden = requests.length === 0;
  $('share-request-site').textContent = active
    ? `${active.title} · ${active.origin}`
    : 'Open the web page you want to share.';
  const nextRequests = JSON.stringify([active?.id, active?.owner, requests]);
  if (nextRequests !== requestButtons) {
    requestButtons = nextRequests;
    elements.requests.replaceChildren(
      ...requests.map(({ id, label }) => {
        const labelText = active?.owner && active.owner !== id ? 'Transfer to' : 'Share with';
        const element = button(`${labelText} ${label}`, () => share(id));
        element.disabled = !active;
        return element;
      }),
    );
  }
}

function renderEmbeddedFrames(active, embeds, { $, button, shareEmbedded }) {
  $('embedded-frames').hidden = !active?.owner || !embeds.length;
  $('embedded-frame-actions').replaceChildren(
    ...embeds.map((frame) => {
      const duplicates = embeds.filter(({ origin }) => frame.origin === origin).length > 1;
      const source = duplicates ? `${frame.origin} (frame ${frame.frameId})` : frame.origin;
      return button(`${frame.shared ? 'Release' : 'Share'} ${source}`, () => shareEmbedded(active.id, frame));
    }),
  );
}

function renderApprovals(approvals, { button, document, elements, review, screenshot }) {
  elements.reviews.hidden = approvals.length === 0;
  const nextApprovals = approvals.map(({ id }) => id).join();
  if (nextApprovals !== approvalCards)
    elements.reviews.replaceChildren(
      ...approvals.map(({ id, label, origin, description, preview, points = [] }) => {
        const block = document.createElement('article');
        block.className = 'review';
        const heading = document.createElement('h2');
        heading.textContent = description;
        const details = document.createElement('p');
        details.className = 'secondary';
        details.textContent = `${label} · ${origin}`;
        const actions = document.createElement('div');
        actions.className = 'actions';
        actions.append(
          button('Allow once', () => review(id, true), 'primary'),
          button('Decline', () => review(id, false)),
        );
        block.append(heading, details);
        if (preview && screenshot) block.append(screenshot.approvalPreview(preview, points));
        block.append(actions);
        return block;
      }),
    );
  approvalCards = nextApprovals;
}

function renderHandoffs(active, handoffs, { $, button, document, notice, send }) {
  const activeHandoffs = handoffs.filter(({ tabId }) => tabId === active?.id);
  $('handoffs').hidden = !activeHandoffs.length;
  const nextHandoffs = activeHandoffs.map(({ id }) => id).join();
  if (nextHandoffs !== handoffCards)
    $('handoffs').replaceChildren(
      ...activeHandoffs.map(({ id, tabId, origin, label, reason, instructions }) => {
        const request = document.createElement('article');
        request.className = 'review';
        const title = document.createElement('h2');
        const steps = {
          login: 'Sign in, then click Continue',
          verification: 'Complete the verification, then click Continue',
        };
        title.textContent = steps[reason] ?? 'Complete the step, then click Continue';
        const site = document.createElement('p');
        site.className = 'secondary';
        site.textContent = `${label} · ${origin}`;
        const details = document.createElement('p');
        details.textContent = instructions || reason;
        const actions = document.createElement('div');
        actions.className = 'actions';
        actions.append(
          button('Continue', () => send('resume-handoff', { handoffId: id, tabId }).catch(notice), 'primary'),
        );
        request.append(title, site, details, actions);
        return request;
      }),
    );
  handoffCards = nextHandoffs;
}

function activityItem(document, { at, message }) {
  const item = document.createElement('li');
  const time = document.createElement('time');
  time.className = 'activity-time';
  time.dateTime = new Date(at).toISOString();
  time.textContent = new Date(at).toLocaleTimeString();
  const text = document.createElement('span');
  text.textContent = message;
  item.append(time, text);
  return item;
}

function historyItem(document, { prompt, tabs, steps, outcome, result }) {
  const item = document.createElement('li');
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = `${prompt} · ${outcome}`;
  const scope = document.createElement('p');
  scope.textContent = tabs.length ? `Tabs ${tabs.join(', ')}` : 'No tabs used';
  const list = document.createElement('ol');
  for (const { name, outcome } of steps) {
    const step = document.createElement('li');
    step.textContent = `${name} · ${outcome}`;
    list.append(step);
  }
  details.append(summary, scope, list);
  if (result) {
    const reply = document.createElement('p');
    reply.textContent = result;
    details.append(reply);
  }
  item.append(details);
  return item;
}

function connectionState(nativeStatus, nativeEnabled) {
  if (nativeStatus === 'Connected') return 'connected';
  return nativeEnabled ? 'pending' : 'off';
}

export function renderStatus(next, { $, document, elements }) {
  const { activity, nativeStatus, nativeEnabled, tasks = [] } = next;
  $('task-history').replaceChildren(...tasks.map((entry) => historyItem(document, entry)));
  elements.activity.replaceChildren(...activity.map((entry) => activityItem(document, entry)));
  // Rewriting an unchanged live region makes some screen readers announce it again.
  if (elements.status.textContent !== nativeStatus) elements.status.textContent = nativeStatus;
  $('companion-install-command').hidden = nativeStatus !== companionNotInstalled;
  $('companion-install-profile').textContent = next.companionProfile ? ` --profile ${next.companionProfile}` : '';
  elements.connect.textContent = nativeEnabled ? 'Disconnect companion' : 'Connect companion';
  elements.connect.disabled = false;
  elements.light.dataset.state = connectionState(nativeStatus, nativeEnabled);
  const profile = $('companion-profile');
  if (document.activeElement !== profile && next.companionProfile !== undefined) profile.value = next.companionProfile;
  profile.disabled = nativeEnabled || next.companionProfile === undefined;
  $('save-companion-profile').disabled = profile.disabled;
}

export function renderTab(next, controls) {
  const { active, panel, paused, requests, approvals, embeds = [], handoffs = [] } = next;
  const { $, elements, screenshot, readSnapshotTab } = controls;
  const own = active?.owner === panel;
  renderActiveHeading(elements, active, paused);
  renderShareControls(elements, active, own);
  screenshot?.render(own);
  renderAttachments($, active);
  elements.release.hidden = !active?.owner;
  $('take-over').hidden = !active?.owner || handoffs.some(({ tabId }) => tabId === active.id);
  if (!own || readSnapshotTab() !== active?.id) elements.outline.hidden = true;
  renderShareRequests(active, requests, controls);
  renderEmbeddedFrames(active, embeds, controls);
  renderApprovals(approvals, controls);
  renderHandoffs(active, handoffs, controls);
}
