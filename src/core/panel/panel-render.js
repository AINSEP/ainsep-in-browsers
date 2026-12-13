import { matchesSnapshot } from './panel-tab-tools.js';

// Keep the current controls and their focus when polling returns the same data.
const rendered = new WeakMap();
function changed(node, value) {
  const key = JSON.stringify(value);
  if (rendered.get(node) === key) return false;
  rendered.set(node, key);
  return true;
}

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
    effort: $('effort'),
  };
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
  if (changed(elements.requests, [active?.id, active?.owner, requests])) {
    const choices = () =>
      requests.map(({ id, label }) => {
        const labelText = active?.owner && active.owner !== id ? 'Transfer to' : 'Share with';
        const element = button(`${labelText} ${label}`, () => share(id));
        element.disabled = !active;
        return element;
      });
    elements.requests.replaceChildren(...choices());
    $('chat-share-requests').replaceChildren(...choices());
  }
  $('add-tab').disabled = !active || (elements.chatShare.disabled && !requests.length);
}

function renderEmbeddedFrames(active, embeds, { $, button, shareEmbedded }) {
  $('embedded-frames').hidden = !active?.owner || !embeds.length;
  if (!changed($('embedded-frame-actions'), [active?.id, embeds])) return;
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
  if (changed(elements.reviews, nextApprovals))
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
}

function renderHandoffs(active, handoffs, { $, button, document, notice, send }) {
  const activeHandoffs = handoffs.filter(({ tabId }) => tabId === active?.id);
  $('handoffs').hidden = !activeHandoffs.length;
  const nextHandoffs = activeHandoffs.map(({ id }) => id).join();
  if (changed($('handoffs'), nextHandoffs))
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

function renderCompanionIcon(icon, light, status) {
  const state = status === 'Connected' ? 'connected' : status === 'Connecting…' ? 'pending' : 'off';
  const label = { connected: 'Companion connected', pending: 'Companion connecting', off: 'Companion not connected' }[
    state
  ];
  icon.dataset.state = state;
  light.dataset.state = state;
  icon.setAttribute('aria-label', label);
}

export function renderStatus(next, { $, document, elements }) {
  const { activity, nativeStatus, nativeEnabled, tasks = [] } = next;
  if (changed($('task-history'), tasks))
    $('task-history').replaceChildren(...tasks.map((entry) => historyItem(document, entry)));
  if (changed(elements.activity, activity))
    elements.activity.replaceChildren(...activity.map((entry) => activityItem(document, entry)));
  // Rewriting an unchanged live region makes some screen readers announce it again.
  if (elements.status.textContent !== nativeStatus) elements.status.textContent = nativeStatus;
  $('companion-install-profile').textContent = next.companionProfile ? ` --profile ${next.companionProfile}` : '';
  elements.connect.textContent = nativeEnabled ? 'Disconnect companion' : 'Connect companion';
  elements.connect.disabled = false;
  renderCompanionIcon($('companion-status'), elements.light, nativeStatus);
  const profile = $('companion-profile');
  if (document.activeElement !== profile && next.companionProfile !== undefined) profile.value = next.companionProfile;
  profile.disabled = nativeEnabled || next.companionProfile === undefined;
  $('save-companion-profile').disabled = profile.disabled;
}

export function renderTab(next, controls) {
  const { active, panel, paused, requests, approvals, embeds = [], handoffs = [] } = next;
  const { $, elements, screenshot, snapshotTab } = controls;
  const own = active?.owner === panel;
  renderActiveHeading(elements, active, paused);
  renderShareControls(elements, active, own);
  screenshot?.render(own);
  renderAttachments($, active);
  elements.release.hidden = !active?.owner;
  $('take-over').hidden = !active?.owner || handoffs.some(({ tabId }) => tabId === active.id);
  if (!own || !matchesSnapshot(active, snapshotTab)) elements.outline.hidden = true;
  renderShareRequests(active, requests, controls);
  renderEmbeddedFrames(active, embeds, controls);
  renderApprovals(approvals, controls);
  renderHandoffs(active, handoffs, controls);
}
