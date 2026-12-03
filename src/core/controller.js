import { safeUrl, webUrl } from './urls.js';
import { frameChain } from './frame-chain.js';
import { maxAttachmentBytes } from '../protocol/limits.js';
import { validateCall } from '../protocol/tools.js';

const approvalLifetimeMs = 100_000;
const screenshotLifetimeMs = 120_000;
const maxSessions = 24;
const snapshotBudget = 4_600;
const maxEmbeddedGrants = 5;
const encoder = new TextEncoder();
const actionNames = { browser_click: 'click', browser_type: 'type', browser_select: 'select', browser_upload: 'upload', browser_press: 'press', browser_check: 'check' };

export function createController({ browser, files, dialogs, nativeInput, capture, diagnostics }, { onChange = () => {}, onOperation = () => {}, onInvalidated = () => {}, now = Date.now, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout, newId = () => crypto.randomUUID() } = {}) {
  const tabs = new Map();
  const clients = new Map();
  const requests = new Map();
  const approvals = new Map();
  const busy = new Set();
  const activity = [];
  let paused = false;
  let stopEpoch = 0;

  function record(message) {
    activity.unshift({ at: now(), message });
    activity.splice(12);
    onChange();
  }

  function finishApproval(id, answer) {
    const pending = approvals.get(id);
    if (!pending) return;
    clearTimer(pending.timer);
    approvals.delete(id);
    pending.resolve(answer);
    onChange();
  }

  function clearPicture(state) {
    clearTimer(state?.picture?.timer);
    if (state) state.picture = undefined;
  }

  function release(tabId) {
    const state = tabs.get(tabId);
    if (!tabs.delete(tabId)) return;
    clearPicture(state);
    onInvalidated(tabId, 'released');
    for (const [id, pending] of approvals) {
      if (pending.tabId === tabId) finishApproval(id, false);
    }
    onChange();
  }

  function disconnect(owner) {
    clients.delete(owner);
    browser.forgetOwner?.(owner);
    requests.delete(owner);
    for (const [tabId, tab] of tabs) if (tab.owner === owner) release(tabId);
    onChange();
  }

  function connect(owner, label) {
    if (clients.size >= maxSessions && !clients.has(owner)) throw new Error('Ainsep has too many connected sessions.');
    clients.set(owner, label);
    onChange();
  }

  function stop() {
    paused = true;
    stopEpoch++;
    requests.clear();
    for (const id of tabs.keys()) release(id);
    record('Stopped. All shared tabs were released.');
  }

  async function getShared(owner, tabId) {
    const state = tabs.get(tabId);
    if (paused || !clients.has(owner) || state?.owner !== owner) throw new Error('This tab is not shared with your session.');
    const current = await browser.tab(tabId);
    const url = webUrl(current.url);
    if (!url || url.origin !== state.origin || !await browser.hasAccess(url)) {
      if (tabs.get(tabId) === state) release(tabId);
      throw new Error('The tab changed sites or access was revoked. Share it again in Ainsep.');
    }
    if (tabs.get(tabId) !== state || paused) throw new Error('The tab was released.');
    return { state, url, tab: current };
  }

  async function share({ tabId, origin, owner, panel, transfer }, canCommit) {
    const startedAt = stopEpoch;
    if (!clients.has(owner) || (owner !== panel && !requests.has(owner))) throw new Error('That connection is no longer waiting.');
    const current = await browser.tab(tabId);
    const url = webUrl(current.url);
    if (!url || url.origin !== origin || !await browser.hasAccess(url)) {
      throw new Error('The selected tab changed or browser access was declined.');
    }
    if (canCommit && !canCommit()) return false;
    const previous = tabs.get(tabId);
    if (startedAt !== stopEpoch) throw new Error('Ainsep stopped while the share was pending.');
    if (previous && previous.owner !== owner && !transfer) throw new Error('This tab already has an owner. Use Transfer to move it.');
    if (!clients.has(owner) || (owner !== panel && !requests.has(owner))) throw new Error('The connection closed.');
    release(tabId);
    paused = false;
    tabs.set(tabId, { owner, origin, refs: new Map(), files: new Map(), embeds: new Map(), framesRevision: 0 });
    requests.delete(owner);
    record(`Shared ${url.origin} with ${clients.get(owner)}.`);
    return true;
  }

  function tabChanged(tabId, change) {
    const state = tabs.get(tabId);
    if (!state || !(change.url || change.status === 'loading')) return;
    if (change.url && webUrl(change.url)?.origin !== state.origin) {
      release(tabId);
      record('Released a tab that moved to a different site.');
      return;
    }
    state.refs = new Map();
    clearPicture(state);
    onInvalidated(tabId, 'navigating');
    for (const [id, pending] of approvals) {
      if (pending.tabId === tabId) finishApproval(id, false);
    }
    onChange();
  }

  function frameChanged({ tabId, frameId, documentId }) {
    const state = tabs.get(tabId);
    if (!state) return;
    state.framesRevision++;
    if (frameId === 0) clearPicture(state);
    for (const [id, grant] of state.embeds) {
      if (frameId === 0 ? grant.rootDocumentId !== documentId
        : grant.frameId === frameId && id !== documentId) state.embeds.delete(id);
    }
    if (frameId === 0 || [...state.refs.values()].some((entry) => entry.frameId === frameId && entry.documentId !== documentId)) {
      state.refs = new Map();
    }
    onChange();
  }

  function allowedFrame(state, frame, root) {
    const origin = webUrl(frame.url)?.origin;
    if (!origin || frame.documentLifecycle !== 'active') return false;
    if (origin === state.origin) return true;
    const grant = state.embeds.get(frame.documentId);
    return grant?.rootDocumentId === root.documentId && grant.origin === origin && grant.frameId === frame.frameId;
  }

  async function embeddedFrames(tabId) {
    const state = tabs.get(tabId);
    if (!state) return [];
    const { documentId: rootId } = await documentScope(state.owner, tabId);
    const frames = await browser.frames(tabId) ?? [];
    const root = frames.find((frame) => frame.frameId === 0 && frame.documentId === rootId);
    if (!root || tabs.get(tabId) !== state) return [];
    return frames.filter((frame) => frame.documentId && frame.frameId !== 0 && frame.documentLifecycle === 'active')
      .map((frame) => ({ documentId: frame.documentId, frameId: frame.frameId, rootDocumentId: rootId,
        origin: webUrl(frame.url)?.origin, shared: Boolean(allowedFrame(state, frame, root)) }))
      .filter(({ origin }) => origin && origin !== state.origin).slice(0, 24);
  }

  async function shareEmbedded({ tabId, rootDocumentId, documentId, origin, enabled }) {
    const state = tabs.get(tabId);
    if (!state) throw new Error('Share the tab before sharing one of its embedded frames.');
    if (!enabled) {
      const grant = state.embeds.get(documentId);
      if (!grant || grant.rootDocumentId !== rootDocumentId || grant.origin !== origin) return;
      state.embeds.delete(documentId);
      state.refs = new Map();
      record(`Released the embedded frame from ${origin}.`);
      return;
    }
    if (state.embeds.size >= maxEmbeddedGrants && !state.embeds.has(documentId)) throw new Error('Share up to five embedded frames at a time.');
    const { documentId: rootId } = await documentScope(state.owner, tabId);
    if (rootId !== rootDocumentId) throw new Error('The main page changed. Choose the frame again.');
    const revision = state.framesRevision;
    const frames = await browser.frames(tabId) ?? [];
    const chain = frameChain(frames, documentId);
    const leaf = chain[0];
    const root = chain.at(-1);
    const url = webUrl(leaf?.url);
    if (chain.length < 2 || root.documentId !== rootDocumentId || !url || url.origin !== origin || origin === state.origin
      || !await browser.hasAccess(url)) throw new Error('The embedded frame changed or site access was declined.');
    if (paused || tabs.get(tabId) !== state || revision !== state.framesRevision) throw new Error('The page or session changed before sharing the frame.');
    if (state.embeds.size >= maxEmbeddedGrants && !state.embeds.has(documentId)) throw new Error('Share up to five embedded frames at a time.');
    state.embeds.set(documentId, { rootDocumentId, origin, frameId: leaf.frameId });
    state.refs = new Map();
    record(`Shared the embedded frame from ${origin} with ${clients.get(state.owner)}.`);
  }

  function ask({ owner, tabId, origin, description, preview, points, signal }) {
    if (signal?.aborted || paused) return Promise.resolve(false);
    const id = newId();
    return new Promise((resolve) => {
      const cancel = () => finishApproval(id, false);
      const timer = setTimer(cancel, approvalLifetimeMs);
      approvals.set(id, {
        owner, tabId, origin, description, preview, points, label: clients.get(owner), timer,
        resolve: (answer) => {
          signal?.removeEventListener('abort', cancel);
          resolve(answer);
        },
      });
      signal?.addEventListener('abort', cancel, { once: true });
      onChange();
    });
  }

  async function snapshot(owner, { tabId, includeText = false }) {
    const { state, url } = await getShared(owner, tabId);
    const refs = new Map();
    state.refs = refs;
    const candidates = await browser.frames(tabId) ?? [];
    const main = candidates.find((frame) => frame.frameId === 0 && frame.documentLifecycle === 'active' && frame.documentId);
    if (!main || new URL(main.url).href !== url.href) throw new Error('The page is still changing. Try a new snapshot.');
    const eligible = candidates.filter((frame) => frame !== main && frame.documentId
      && frameChain(candidates, frame.documentId).at(-1)?.documentId === main.documentId && allowedFrame(state, frame, main));
    const selected = [main, ...eligible].slice(0, 6);
    const frames = [];
    let skipped = candidates.length - selected.length;
    let remaining = snapshotBudget;
    for (const [index, frame] of selected.entries()) {
      if (tabs.get(tabId) !== state || state.refs !== refs) throw new Error('The page changed during the snapshot.');
      try {
        const frameUrl = webUrl(frame.url);
        const embedded = frame !== main && frameChain(candidates, frame.documentId).some((entry) => webUrl(entry.url)?.origin !== url.origin);
        if (embedded && !await browser.hasAccess(frameUrl)) { skipped++; continue; }
        const read = await browser.runInPage(tabId, frame.documentId, {
          kind: 'snapshot', origin: frameUrl.origin, snapshotId: newId(), includeText,
          maxElements: frame === main ? 40 : 10,
        });
        const result = { frameId: frame.frameId, url: safeUrl(frame.url), title: read.title, elements: [], omitted: read.omitted };
        if (includeText) result.text = read.text.slice(0, frame === main ? 1100 : 160);
        remaining -= encoder.encode(JSON.stringify(result)).length + 1;
        if (remaining < 0) {
          skipped += selected.length - index;
          break;
        }
        for (const element of read.elements) {
          const size = encoder.encode(JSON.stringify(element)).length + 1;
          if (size > remaining) {
            result.omitted = true;
            break;
          }
          remaining -= size;
          refs.set(element.ref, { documentId: frame.documentId, frameId: frame.frameId, origin: frameUrl.origin, embedded });
          result.elements.push(element);
        }
        frames.push(result);
      } catch (error) {
        if (frame === main) throw error;
        skipped++;
      }
    }
    if (tabs.get(tabId) !== state || state.refs !== refs) throw new Error('The page changed during the snapshot.');
    return { tabId, untrustedPageContent: true, frames, skippedFrames: skipped };
  }

  async function act(owner, name, args, signal) {
    const { tabId, ref } = args;
    const { state, url } = await getShared(owner, tabId);
    const refs = state.refs;
    const entry = refs.get(ref);
    if (!entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
    const action = actionNames[name];
    const files = action === 'upload' ? args.fileIds.map((id) => state.files.get(id)) : undefined;
    if (files?.some((file) => !file)) throw new Error('Select files again in the side panel.');
    const frame = entry.embedded ? await frameScope(owner, tabId, entry) : undefined;
    const request = { origin: entry.origin, action, ref, label: args.label, key: args.key, checked: args.checked };
    if (files) request.files = files.map(({ name, mimeType }) => ({ name, mimeType }));
    const target = await browser.runInPage(tabId, entry.documentId, { ...request, kind: 'inspect' });
    const element = `${target.role} “${target.label}”`;
    const description = {
      type: () => `Replace text in ${element} with “${args.text.slice(0, 180)}${args.text.length > 180 ? '…' : ''}”`,
      select: () => `Select “${args.label}” in ${element}`,
      upload: () => `Attach ${files.map(({ name }) => name).join(', ')} to ${element}`,
      click: () => `Click ${element}`,
      press: () => `Press ${args.key} on ${element}`,
      check: () => `${args.checked ? 'Check' : 'Uncheck'} ${element}`,
    }[action]();
    if (!await ask({ owner, tabId, origin: entry.origin, description, signal })) throw new Error('Action declined, cancelled, or timed out.');
    const current = await getShared(owner, tabId);
    if (current.state !== state || state.refs !== refs || signal?.aborted) throw new Error('The page or session changed before the action.');
    if (files && args.fileIds.some((id, index) => state.files.get(id) !== files[index])) {
      throw new Error('The attachments changed while approval was pending.');
    }
    let requireLocalPoint;
    if (frame) {
      await frame.check();
      requireLocalPoint = await browser.runInPage(tabId, entry.documentId, { ...request, kind: 'pointer-point',
        signature: target.signature, frameLocal: true, forAct: true, reveal: true });
      await mapPoint(frame, requireLocalPoint);
      signal?.throwIfAborted();
    }
    const opening = dialogs?.opening(tabId);
    try {
      const dispatch = browser.runInPage(tabId, entry.documentId, { ...request, kind: 'act', signature: target.signature, text: args.text, files, requireLocalPoint });
      const result = opening ? await Promise.race([
        dispatch,
        opening.result.then(() => ({ dispatched: 'queued', requiresDialog: true, observed: 'Chrome opened a JavaScript dialog. Handle it before continuing.' })),
      ]) : await dispatch;
      record(`${action[0].toUpperCase() + action.slice(1)} dispatched on ${entry.origin}.`);
      if (!entry.embedded && result.dispatched === true && !['press', 'check'].includes(action) && !url.search && !url.hash) {
        onOperation({ tabId, origin: url.origin, action, path: url.pathname, role: target.role, label: target.label, option: args.label });
      }
      return { tabId, action, ...result };
    } catch (error) {
      if (error.name === 'PageOperationError') throw error;
      return { tabId, action, dispatched: 'unknown', observed: 'The document stopped responding. Inspect the page before retrying.' };
    } finally {
      opening?.close();
    }
  }

  async function pressNative(owner, { tabId, ref, key, shift }, signal) {
    if (!nativeInput?.keyboard) throw new Error('Native keys are unavailable in this browser.');
    const scope = await documentScope(owner, tabId);
    const { origin, documentId, check } = scope;
    const entry = tabs.get(tabId)?.refs.get(ref);
    if (!entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
    if (entry.documentId !== documentId) throw new Error('Native keys are available on main-page controls.');
    const request = { origin, action: 'press', ref, key, native: true };
    const target = await browser.runInPage(tabId, documentId, { ...request, kind: 'inspect' });
    const description = `Press ${shift ? 'Shift+' : ''}${key} on ${target.role} “${target.label}” using native keyboard input`;
    if (!await ask({ owner, tabId, origin, description, signal })) throw new Error('Key press declined or cancelled.');
    await check();
    signal?.throwIfAborted();
    const opening = dialogs?.opening(tabId);
    const probe = (kind) => browser.runInPage(tabId, documentId, { ...request, kind, signature: target.signature });
    try {
      const result = await nativeInput.keyboard({ tabId, signal, check, key, shift, opening,
        prepare: () => probe('key-focus'), verify: () => probe('key-verify') });
      record(`Native key press requested on ${origin}.`);
      return { tabId, action: 'press', ...result };
    } finally {
      opening?.close();
    }
  }

  async function navigate(owner, { tabId, url: destination }, signal) {
    const { state, url } = await getShared(owner, tabId);
    const next = webUrl(destination);
    if (!next || next.origin !== url.origin) throw new Error('Navigation is limited to the shared site.');
    if (!await ask({ owner, tabId, origin: url.origin, description: `Open ${safeUrl(next.href)}`, signal })) {
      throw new Error('Navigation declined, cancelled, or timed out.');
    }
    const current = await getShared(owner, tabId);
    if (current.state !== state || current.url.href !== url.href || signal?.aborted) {
      throw new Error('The page or session changed before navigation.');
    }
    tabChanged(tabId, { status: 'loading' });
    await browser.navigate(tabId, next.href);
    record(`Navigation requested on ${url.origin}.`);
    if (!next.search && !next.hash) onOperation({ tabId, origin: url.origin, action: 'navigate', path: next.pathname });
    return { tabId, dispatched: true, observed: 'Chrome accepted the navigation. Take a snapshot after it loads.' };
  }

  async function attachFiles(tabId, origin, files) {
    const state = tabs.get(tabId);
    if (!state || state.origin !== origin) throw new Error('Share this tab before choosing attachments.');
    await getShared(state.owner, tabId);
    if (!Array.isArray(files) || files.length > 4) throw new Error('Select up to four files.');
    let length = 0;
    const stored = new Map();
    for (const file of files) {
      if (typeof file?.name !== 'string' || !file.name || file.name.length > 200 || /[\\/\u0000-\u001f]/.test(file.name)
        || typeof file.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)
        || file.data.length % 4 || typeof file.mimeType !== 'string' || file.mimeType.length > 120) {
        throw new Error('An attachment could not be read.');
      }
      length += file.data.length;
      if (length > Math.ceil(maxAttachmentBytes * 4 / 3) + 16) throw new Error('Attachments must total at most 6 MiB.');
      stored.set(newId(), { name: file.name, mimeType: file.mimeType, data: file.data });
    }
    state.files = stored;
    onChange();
  }

  async function documentScope(owner, tabId) {
    const { state, url } = await getShared(owner, tabId);
    const frames = await browser.frames(tabId);
    const frame = frames?.find(({ frameId, documentLifecycle }) => frameId === 0 && documentLifecycle === 'active');
    if (!frame?.documentId || frame.url !== url.href) throw new Error('The page is still changing. Try again once it loads.');
    const refs = state.refs;
    async function check() {
      const current = await getShared(owner, tabId);
      const frames = await browser.frames(tabId);
      const sameDocument = frames?.some((entry) => entry.frameId === 0 && entry.documentId === frame.documentId
        && entry.documentLifecycle === 'active' && entry.url === current.url.href);
      if (!sameDocument || tabs.get(tabId) !== state || state !== current.state || state.refs !== refs || current.url.href !== url.href) {
        throw new Error('The page or session changed.');
      }
    }
    await check();
    return { tabId, origin: url.origin, href: url.href, documentId: frame.documentId, check };
  }

  async function frameScope(owner, tabId, target, preparedScope) {
    const scope = preparedScope ?? await documentScope(owner, tabId);
    const state = tabs.get(tabId);
    const frames = await browser.frames(tabId) ?? [];
    const found = frames.find((frame) => frame.documentLifecycle === 'active'
      && (target.documentId ? frame.documentId === target.documentId : frame.frameId === target.frameId));
    if (!found) throw new Error('That embedded document is no longer active.');
    const { documentId } = found;
    const origin = webUrl(found.url)?.origin;
    async function check(forPointer = false) {
      await scope.check();
      const current = await browser.frames(tabId) ?? [];
      const chain = frameChain(current, documentId);
      const root = chain.at(-1);
      const leaf = chain[0];
      if (root?.documentId !== scope.documentId || webUrl(leaf?.url)?.origin !== origin || !allowedFrame(state, leaf, root)) {
        throw new Error('The embedded document changed or its access was released.');
      }
      for (const frame of forPointer ? chain : [leaf]) {
        const url = webUrl(frame.url);
        if (!allowedFrame(state, frame, root) || !url || !await browser.hasAccess(url)) {
          throw new Error('Share the embedded document and its parent frames before interacting.');
        }
      }
      await scope.check();
      return chain;
    }
    await check();
    return { tabId, documentId, origin, check };
  }

  async function mapPoint(scope, localPoint) {
    const chain = await scope.check(true);
    let point = localPoint;
    for (let index = 0; index + 1 < chain.length; index++) {
      const child = chain[index];
      const parent = chain[index + 1];
      const { index: childIndex } = await browser.frameGeometry(scope.tabId, child.documentId,
        { kind: 'parent-index', origin: webUrl(child.url).origin });
      point = await browser.frameGeometry(scope.tabId, parent.documentId,
        { kind: 'owner-point', origin: webUrl(parent.url).origin, index: childIndex, point });
    }
    await scope.check(true);
    return point;
  }

  async function visualScope(tabId) {
    const state = tabs.get(tabId);
    if (!state) throw new Error('Share this tab before recording.');
    const scope = await documentScope(state.owner, tabId);
    // A new snapshot replaces element references without changing the recorded document.
    scope.check = async () => {
      const current = await getShared(state.owner, tabId);
      const frames = await browser.frames(tabId);
      const samePage = frames?.some((frame) => frame.frameId === 0 && frame.documentLifecycle === 'active'
        && frame.documentId === scope.documentId && frame.url === current.url.href);
      if (state !== current.state || tabs.get(tabId) !== state || current.url.href !== scope.href || !samePage) throw new Error('The recorded tab navigated or was released.');
    };
    return { ...scope, grant: state };
  }

  async function screenshot(owner, { tabId, imageBytes, region, ref, fullPage }, signal) {
    const { origin, documentId, check } = await documentScope(owner, tabId);
    const state = tabs.get(tabId);
    const entry = ref && state.refs.get(ref);
    if (ref && entry?.documentId !== documentId) throw new Error('Take a fresh snapshot and choose a main-page element for the screenshot.');
    clearPicture(state);
    const pictureId = nativeInput?.pointer && !fullPage ? newId() : undefined;
    const image = await capture.screenshot({ tabId, origin, documentId, signal, imageBytes, region, elementRef: ref, pictureId, fullPage });
    const expiresAt = now() + screenshotLifetimeMs;
    await check();
    const preview = `data:${image.mimeType};base64,${image.data}`;
    let description = 'Share this masked screenshot with the session?';
    if (fullPage) description = 'Share this masked full-page screenshot with the session?';
    else if (image.target) description = `Share a masked screenshot of ${image.target.role} “${image.target.label}”?`;
    else if (region) description = 'Share this masked screenshot region with the session?';
    const approved = await ask({ owner, tabId, origin, description, preview, signal });
    if (!approved || signal?.aborted) throw new Error('Screenshot sharing was declined or cancelled.');
    await check();
    signal?.throwIfAborted();
    const screenshotId = image.pointerReady && pictureId && now() < expiresAt ? pictureId : undefined;
    if (screenshotId) {
      const picture = { id: screenshotId, documentId, expiresAt, preview, imageBytes, region, elementRef: ref, data: image.data,
        bounds: image.region ?? { x: 0, y: 0, ...image.viewport } };
      picture.timer = setTimer(() => {
        if (state.picture === picture) clearPicture(state);
      }, expiresAt - now());
      picture.timer.unref?.();
      state.picture = picture;
    }
    record(`Shared a screenshot of ${origin}.`);
    return { tabId, regionsMasked: image.regionsMasked, width: image.width, height: image.height,
      viewport: image.viewport, region: image.region, ...(fullPage && { fullPage: true, documentSize: image.documentSize }),
      ...(image.target && { target: image.target, untrustedPageContent: true }),
      ...(screenshotId && { screenshotId }),
      image: { mimeType: image.mimeType, data: image.data } };
  }

  async function pointAtPicture(owner, { tabId, screenshotId, gesture, point, end }, signal) {
    if (!nativeInput?.pointer) throw new Error('Screenshot pointer actions are unavailable in this browser.');
    const scope = await documentScope(owner, tabId);
    const state = tabs.get(tabId);
    const picture = state.picture;
    const unavailable = 'That screenshot is stale or belongs to another tab. Take a new screenshot.';
    if (picture?.id !== screenshotId || picture.documentId !== scope.documentId || now() >= picture.expiresAt) {
      throw new Error(unavailable);
    }
    const { bounds } = picture;
    const points = [point, end].filter(Boolean);
    if (points.some(({ x, y }) => x < bounds.x || y < bounds.y || x >= bounds.x + bounds.width || y >= bounds.y + bounds.height)) {
      throw new Error('Choose points inside the approved screenshot region.');
    }
    async function check() {
      await scope.check();
      if (state.picture !== picture || now() >= picture.expiresAt) throw new Error(unavailable);
    }
    const hit = (selection, otherPoint, slot) => browser.runInPage(tabId, scope.documentId, {
      kind: 'picture-point', origin: scope.origin, pictureId: screenshotId, point: selection, otherPoint, slot,
    });
    try {
      const receipt = await nativeInput.pointer({
        tabId, signal, check, start: () => hit(point, end, 'start'), end: end && (() => hit(end, point, 'end')),
        gesture: ['click', 'double', 'right'].includes(gesture) ? gesture : undefined,
        checkMotion: end && (() => hit(point, end, 'start')),
        approve: async ({ start, end: finish, session }) => {
          const verifyImage = async () => {
            const currentImage = await capture.screenshot({ tabId, origin: scope.origin, documentId: scope.documentId,
              signal, imageBytes: picture.imageBytes, region: picture.region, elementRef: picture.elementRef, session });
            if (currentImage.data !== picture.data || (picture.elementRef && JSON.stringify(currentImage.region) !== JSON.stringify(bounds))) {
              throw new Error('The visible screenshot changed. Take a new screenshot.');
            }
            await check();
          };
          await verifyImage();
          const verb = { click: 'Click', double: 'Double-click', right: 'Right-click', hover: 'Hover over', drag: 'Drag' }[gesture];
          const label = ({ x, y, role, label }) => `${role} “${label}” at (${x}, ${y})`;
          const description = `${verb} ${label(start)}${finish ? ` onto ${label(finish)}` : ''}`;
          const markers = points.map(({ x, y }) => ({ x: (x - bounds.x) / bounds.width, y: (y - bounds.y) / bounds.height }));
          if (!await ask({ owner, tabId, origin: scope.origin, description, preview: picture.preview, points: markers, signal })) {
            throw new Error('Pointer action declined or cancelled.');
          }
          signal?.throwIfAborted();
          await verifyImage();
        },
      });
      record(`Screenshot pointer action dispatched on ${scope.origin}.`);
      return { tabId, ...receipt };
    } finally {
      if (state.picture === picture) clearPicture(state);
    }
  }

  async function handoff(owner, { tabId, action, reason, instructions }) {
    const { state, url } = await getShared(owner, tabId);
    if (action === 'status') return { tabId, status: state.handoff ? 'waiting_for_user' : 'ready' };
    if (busy.has(tabId)) throw new Error('Finish the current tool call before handing over the tab.');
    if (state.handoff) return { tabId, status: 'waiting_for_user' };
    clearPicture(state);
    state.refs = new Map();
    state.handoff = { id: newId(), tabId, origin: url.origin, label: clients.get(owner), reason, instructions };
    record(`Asked the user to take over ${url.origin}.`);
    return { tabId, status: 'waiting_for_user', next: 'Ask the user to complete the step in the tab and choose Resume in the sidebar.' };
  }

  async function resumeHandoff(id, tabId) {
    const state = tabs.get(tabId);
    if (!state?.handoff || state.handoff.id !== id) throw new Error('This handoff is no longer waiting.');
    const { url } = await getShared(state.owner, tabId);
    if (state.handoff?.id !== id) throw new Error('This handoff already resumed.');
    state.handoff = undefined;
    state.refs = new Map();
    record(`Resumed the browser session on ${url.origin}.`);
    return { tabId, status: 'ready' };
  }

  async function scroll(owner, { tabId, direction, pixels = 700, ref }, signal) {
    const scope = await documentScope(owner, tabId);
    const reference = ref === undefined ? undefined : tabs.get(tabId)?.refs.get(ref);
    if (ref !== undefined && !reference) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
    const frame = reference?.embedded ? await frameScope(owner, tabId, reference, scope) : scope;
    const { origin, documentId, check } = frame;
    const target = reference?.documentId ?? documentId;
    const input = { origin, ref, direction, pixels };
    const { label } = await browser.runInPage(tabId, target, { ...input, kind: 'scroll-inspect' });
    if (!await ask({ owner, tabId, origin, description: `Scroll ${label} ${direction} by ${pixels} pixels`, signal })) {
      throw new Error('Scrolling declined, cancelled, or timed out.');
    }
    await check();
    signal?.throwIfAborted();
    const result = await browser.runInPage(tabId, target, { ...input, kind: 'scroll', label });
    record(`Scroll dispatched on ${origin}.`);
    return { tabId, ...result };
  }

  async function history(owner, { tabId, direction }, signal) {
    const { origin, documentId, check } = await documentScope(owner, tabId);
    const request = { origin, direction };
    const entry = await browser.runInPage(tabId, documentId, { ...request, kind: 'history-inspect' });
    const description = direction === 'reload' ? `Reload ${safeUrl(entry.url)}` : `Go ${direction} to ${safeUrl(entry.url)}`;
    if (!await ask({ owner, tabId, origin, description, signal })) throw new Error('Navigation declined, cancelled, or timed out.');
    await check();
    signal?.throwIfAborted();
    const result = await browser.runInPage(tabId, documentId, { ...request, kind: 'history', entry });
    tabChanged(tabId, { status: 'loading' });
    record(`History navigation requested on ${origin}.`);
    return { tabId, ...result };
  }

  async function movePointer(owner, name, { tabId, ref, targetRef, gesture }, signal) {
    const scope = await documentScope(owner, tabId);
    const action = gesture ?? (name === 'browser_drag' ? 'drag' : 'hover');
    async function locate(reference) {
      const entry = tabs.get(tabId)?.refs.get(reference);
      if (!entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
      const frame = entry.embedded ? await frameScope(owner, tabId, entry, scope) : undefined;
      const input = { origin: entry.origin, ref: reference, action };
      const target = await browser.runInPage(tabId, entry.documentId, { ...input, kind: 'pointer-inspect' });
      return {
        label: target.label,
        origin: entry.origin,
        point: async (reveal) => {
          await frame?.check(true);
          const local = await browser.runInPage(tabId, entry.documentId, { ...input, kind: 'pointer-point',
            signature: target.signature, reveal, frameLocal: Boolean(frame) });
          return frame ? mapPoint(frame, local) : local;
        },
      };
    }
    const start = await locate(ref);
    const end = targetRef ? await locate(targetRef) : undefined;
    const verb = { click: 'Click', double: 'Double-click', right: 'Right-click', hover: 'Hover over' }[action];
    const destinationSite = end && end.origin !== start.origin ? ` on ${end.origin}` : '';
    const description = end ? `Drag “${start.label}” onto “${end.label}”${destinationSite}` : `${verb} “${start.label}”`;
    if (!await ask({ owner, tabId, origin: start.origin, description, signal })) throw new Error('Pointer action declined or cancelled.');
    await scope.check();
    signal?.throwIfAborted();
    const receipt = await nativeInput.pointer({ tabId, signal, check: scope.check, start: start.point, end: end?.point, gesture });
    record(`Pointer action dispatched on ${scope.origin}.`);
    return { tabId, ...receipt };
  }

  async function find(owner, { tabId, query, frameId }) {
    const scope = frameId ? await frameScope(owner, tabId, { frameId }) : await documentScope(owner, tabId);
    const { matches, ...facts } = await browser.runInPage(tabId, scope.documentId, { kind: 'read-find', origin: scope.origin, query });
    await scope.check();
    const refs = tabs.get(tabId).refs;
    return { tabId, untrustedPageContent: true, ...facts, matches: matches.map(({ ref, ...match }) => (
      ref && refs.has(ref) ? { ...match, ref } : match
    )) };
  }

  async function readElement(owner, { tabId, ref }) {
    const main = await documentScope(owner, tabId);
    const entry = tabs.get(tabId)?.refs.get(ref);
    if (!entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
    const scope = entry.embedded ? await frameScope(owner, tabId, entry, main) : main;
    const element = await browser.runInPage(tabId, entry.documentId, { kind: 'read-ref', origin: scope.origin, ref });
    await scope.check();
    return { tabId, element, untrustedPageContent: true };
  }

  async function extract(owner, { tabId, ref, frameId, fields }) {
    const main = await documentScope(owner, tabId);
    const entry = ref && tabs.get(tabId)?.refs.get(ref);
    if (ref && !entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
    const target = entry?.embedded ? entry : frameId ? { frameId } : undefined;
    const scope = target ? await frameScope(owner, tabId, target, main) : main;
    const extraction = await browser.runInPage(tabId, entry?.documentId ?? scope.documentId, { kind: 'extract',
      origin: scope.origin, ref, fields });
    await scope.check();
    return { tabId, ...extraction, untrustedPageContent: true };
  }

  async function verify(owner, { tabId, ref, query, frameId, condition, value }) {
    const main = await documentScope(owner, tabId);
    const entry = ref && tabs.get(tabId)?.refs.get(ref);
    if (ref && !entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
    const target = entry?.embedded ? entry : frameId ? { frameId } : undefined;
    const scope = target ? await frameScope(owner, tabId, target, main) : main;
    const request = ref ? { kind: 'verify-ref', ref, condition, value } : { kind: 'wait-probe', query };
    const result = await browser.runInPage(tabId, entry?.documentId ?? scope.documentId, { ...request, origin: scope.origin });
    await scope.check();
    const scanLimited = Boolean(result.omitted);
    const conditionMet = condition === 'text_absent' ? !result.matched && !scanLimited : result.matched;
    return { tabId, condition, conditionMet, ...(scanLimited && { scanLimited }) };
  }

  async function pageMetrics(owner, { tabId }) {
    const scope = await documentScope(owner, tabId);
    const metrics = await browser.runInPage(tabId, scope.documentId, { kind: 'page-metrics', origin: scope.origin });
    await scope.check();
    return { tabId, ...metrics };
  }

  async function fillForm(owner, { tabId, fields }, signal) {
    const fieldTools = { text: 'browser_type', select: 'browser_select', check: 'browser_check' };
    const scope = await documentScope(owner, tabId);
    const state = tabs.get(tabId);
    const prepared = [];
    for (const { ref, kind, ...value } of fields) {
      signal?.throwIfAborted();
      const entry = state.refs.get(ref);
      if (!entry) throw new Error('Stale or unknown form reference. Take a fresh snapshot.');
      const frame = entry.embedded ? await frameScope(owner, tabId, entry, scope) : scope;
      const name = fieldTools[kind];
      await browser.runInPage(tabId, entry.documentId, { kind: 'inspect', origin: entry.origin, ref,
        action: actionNames[name], label: value.label, checked: value.checked });
      await frame.check();
      prepared.push({ name, args: { tabId, ref, ...value } });
    }
    const entries = [];
    for (const [index, { name, args }] of prepared.entries()) {
      try {
        signal?.throwIfAborted();
        await scope.check();
        const result = await act(owner, name, args, signal);
        const { dispatched, checked, observed, requiresDialog, verified } = result;
        entries.push({ field: index + 1, dispatched, observed, ...(checked !== undefined && { checked }) });
        if (requiresDialog || ['queued', 'unknown'].includes(dispatched)
          || (name === 'browser_check' ? args.checked !== checked : verified !== true)) {
          return { tabId, complete: false, entries, status: 'inspect_before_continuing' };
        }
      } catch (error) {
        return { tabId, complete: false, entries, failedField: index + 1, error: error.message };
      }
    }
    return { tabId, complete: true, entries };
  }

  async function waitForPage(owner, { tabId, query, ref, frameId, until = 'present', timeoutMs = 4000 }, signal) {
    const main = await documentScope(owner, tabId);
    const entry = ref && tabs.get(tabId)?.refs.get(ref);
    if (ref && !entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
    const target = entry?.embedded ? entry : frameId ? { frameId } : undefined;
    const scope = target ? await frameScope(owner, tabId, target, main) : main;
    const documentId = entry?.documentId ?? scope.documentId;
    const deadline = now() + timeoutMs;
    let limited = false;
    do {
      signal?.throwIfAborted();
      await scope.check();
      const probe = await browser.runInPage(tabId, documentId, { kind: 'wait-probe', origin: scope.origin, query, ref });
      await scope.check();
      const matched = probe.matched === (until === 'present') && (until === 'present' || !probe.omitted);
      if (matched) return { tabId, conditionMet: true, until };
      limited ||= Boolean(probe.omitted);
      await new Promise((resolve) => setTimer(resolve, Math.min(200, Math.max(0, deadline - now()))));
    } while (now() < deadline);
    return { tabId, conditionMet: false, until, timedOut: true, scanLimited: limited };
  }

  async function changeTab(owner, { tabId, action, url: destination }, signal) {
    const { state, url, tab } = await getShared(owner, tabId);
    const refs = state.refs;
    const next = destination && webUrl(destination);
    if (action === 'open' && (!next || next.origin !== url.origin)) throw new Error('New tabs must start on the shared origin.');
    const description = action === 'open' ? `Open ${safeUrl(next.href)} in an Ainsep tab`
      : `${action === 'focus' ? 'Focus' : 'Close'} the shared tab at ${safeUrl(url.href)}`;
    if (!await ask({ owner, tabId, origin: url.origin, description, signal })) throw new Error('Tab action declined or cancelled.');
    const current = await getShared(owner, tabId);
    if (current.state !== state || current.url.href !== url.href) throw new Error('The shared tab changed.');
    signal?.throwIfAborted();
    if (action === 'close') {
      await browser.closeTab(tabId);
      release(tabId);
      return { tabId, disposed: true };
    }
    if (action === 'focus') {
      await browser.focusTab(tabId);
      return { tabId, focused: true };
    }
    const canShareChild = () => !signal?.aborted && !paused && tabs.get(tabId) === state && state.refs === refs;
    if (!canShareChild()) throw new Error('The parent tab changed before the action.');
    const opened = await browser.openTab(next.href, tab);
    const until = now() + 4500;
    while (now() < until && canShareChild()) {
      let child;
      try { child = await browser.tab(opened.id); } catch { break; }
      const committed = webUrl(child?.url);
      if (committed && committed.origin !== next.origin) break;
      if (!canShareChild()) break;
      if (committed && child.status === 'complete') {
        if (!await share({ tabId: child.id, origin: url.origin, owner, panel: owner }, canShareChild)) break;
        const grouped = await browser.groupTab(child, owner, clients.get(owner));
        return { tabId: child.id, opened: true, shared: true, grouped };
      }
      await new Promise((resolve) => setTimer(resolve, 125));
    }
    return { tabId: opened.id, opened: true, shared: false, observed: 'Chrome opened the tab. Share it directly if access is still needed.' };
  }

  async function manageDialog(owner, { tabId, action, text }, signal) {
    const { url } = await getShared(owner, tabId);
    if (action === 'status') return { tabId, ...dialogs.status(tabId) };
    if (action === 'stop') {
      await dialogs.stop(tabId);
      return { tabId, watching: false };
    }
    const scope = await documentScope(owner, tabId);
    if (action === 'watch') return { tabId, ...await dialogs.watch({ ...scope, signal }) };
    const dialog = dialogs.observed(tabId);
    if (!dialog) throw new Error('There is no observed dialog in this tab.');
    if (dialog.manual) throw new Error('Handle this dialog directly in Chrome.');
    const accept = action === 'accept';
    const description = `${accept ? 'Accept' : 'Dismiss'} ${dialog.type} “${dialog.message}”${text ? ` with “${text.slice(0, 180)}”` : ''}`;
    if (!await ask({ owner, tabId, origin: url.origin, description, signal })) throw new Error('Dialog action declined or cancelled.');
    await scope.check();
    signal?.throwIfAborted();
    const receipt = await dialogs.respond(tabId, dialog.id, accept, text);
    record(`Handled a Chrome dialog on ${url.origin}.`);
    return { tabId, ...receipt };
  }

  async function exportPage(owner, name, { tabId, url, durationMs, detail }, signal) {
    const scope = await documentScope(owner, tabId);
    if (name === 'browser_diagnostics') {
      if (detail) {
        if (!await ask({ owner, tabId, origin: scope.origin, description: 'Share individual console and network timing and status events?', signal })) {
          throw new Error('Diagnostic details were declined or cancelled.');
        }
        await scope.check();
        signal?.throwIfAborted();
      }
      const sample = await diagnostics({ ...scope, signal, durationMs, detail });
      await scope.check();
      return { tabId, ...sample };
    }
    const download = name === 'browser_download';
    const file = url && webUrl(url);
    if (download && (!file || file.origin !== scope.origin || file.hash)) throw new Error('Download URLs must be on the shared origin and omit fragments.');
    const description = download ? `Save the file from ${safeUrl(file.href)}${file.search ? ' (includes query parameters)' : ''}` : `Save a PDF of ${safeUrl(scope.href)}`;
    if (!await ask({ owner, tabId, origin: scope.origin, description, signal })) throw new Error('Save declined or cancelled.');
    await scope.check();
    signal?.throwIfAborted();
    const receipt = download ? await files.download({ ...scope, signal, url: file.href }) : await files.exportPdf({ ...scope, signal });
    record(`Requested a ${download ? 'file' : 'PDF'} save from ${scope.origin}.`);
    return { tabId, ...receipt };
  }

  async function batch(owner, steps, signal) {
    const entries = [];
    for (const { name, arguments: args } of steps) {
      try {
        signal?.throwIfAborted();
        const result = await call(owner, name, args, signal);
        const bytes = encoder.encode(JSON.stringify(result)).length;
        entries.push({ name, ...(bytes <= 1100 ? { result } : { omitted: true, tabId: result.tabId }) });
        if ((name === 'browser_check' && result.checked !== args.checked)
          || name === 'browser_navigate' || name === 'browser_history' || result.dispatched === 'queued' || result.dispatched === 'unknown'
          || result.conditionMet === false || result.requiresDialog) return { complete: false, entries, status: 'inspect_before_continuing' };
      } catch (error) {
        return { complete: false, entries, failedTool: name, error: error.message };
      }
    }
    return { complete: true, entries };
  }

  async function call(owner, name, args, signal) {
    if (!clients.has(owner) || signal?.aborted) throw new Error('The session is disconnected.');
    const input = validateCall(name, args);
    if (name === 'browser_batch') return batch(owner, input.steps, signal);
    if (name === 'browser_handoff') return handoff(owner, input);
    if (name === 'browser_request_tab') {
      requests.set(owner, clients.get(owner));
      onChange();
      return { status: 'waiting_for_user', next: 'Ask the user to open Ainsep and share a tab with this session.' };
    }
    if (name === 'browser_list_tabs') {
      const shared = [];
      for (const [tabId, tab] of tabs) {
        if (tab.owner !== owner) continue;
        try {
          const { url } = await getShared(owner, tabId);
          shared.push({ tabId, url: safeUrl(url.href) });
        } catch {
          if (tabs.get(tabId) === tab) release(tabId);
        }
      }
      return { tabs: shared, paused };
    }
    if (name === 'browser_release_tab') {
      await getShared(owner, input.tabId);
      release(input.tabId);
      return { released: true };
    }
    const state = tabs.get(input.tabId);
    if (state?.owner === owner && state.handoff) throw new Error('The tab is waiting for you to resume it in the sidebar.');
    if (name === 'browser_list_attachments') {
      const { state } = await getShared(owner, input.tabId);
      if (state.handoff) throw new Error('The tab is waiting for you to resume it in the sidebar.');
      return { files: [...state.files].map(([id, { name, mimeType }]) => ({ id, name, mimeType })) };
    }
    if (name === 'browser_dialog') return manageDialog(owner, input, signal);
    if (dialogs?.observed(input.tabId)) throw new Error('Handle the Chrome dialog before using other tools in this tab.');
    if (busy.has(input.tabId)) throw new Error('This tab already has a tool call in progress.');
    busy.add(input.tabId);
    try {
      if (name === 'browser_screenshot') return await screenshot(owner, input, signal);
      if (name === 'browser_pointer') return await pointAtPicture(owner, input, signal);
      if (name === 'browser_press' && input.native) return await pressNative(owner, input, signal);
      if (name === 'browser_snapshot') return await snapshot(owner, input);
      if (name === 'browser_extract') return await extract(owner, input);
      if (name === 'browser_fill_form') return await fillForm(owner, input, signal);
      if (name === 'browser_scroll') return await scroll(owner, input, signal);
      if (name === 'browser_history') return await history(owner, input, signal);
      if (name === 'browser_navigate') return await navigate(owner, input, signal);
      if (name === 'browser_hover' || name === 'browser_drag' || (name === 'browser_click' && input.gesture)) {
        return await movePointer(owner, name, input, signal);
      }
      if (name === 'browser_find') return await find(owner, input);
      if (name === 'browser_element') return await readElement(owner, input);
      if (name === 'browser_wait') return await waitForPage(owner, input, signal);
      if (name === 'browser_verify') return await verify(owner, input);
      if (name === 'browser_page_metrics') return await pageMetrics(owner, input);
      if (name === 'browser_tab') return await changeTab(owner, input, signal);
      if (['browser_diagnostics', 'browser_download', 'browser_pdf'].includes(name)) return await exportPage(owner, name, input, signal);
      return await act(owner, name, input, signal);
    } finally {
      busy.delete(input.tabId);
    }
  }

  function stateFor(panel, active) {
    const url = webUrl(active?.url);
    const share = tabs.get(active?.id);
    return {
      paused, panel, activity,
      active: url && { id: active.id, origin: url.origin, title: (active.title ?? url.hostname).slice(0, 160),
        owner: share?.owner, ownerLabel: clients.get(share?.owner), attachments: [...(share?.files.values() ?? [])].map(({ name }) => name) },
      requests: [...requests].map(([id, label]) => ({ id, label })),
      approvals: [...approvals].map(([id, { description, origin, label, preview, points }]) => ({ id, description, origin, label, preview, points })),
      handoffs: [...tabs.values()].flatMap((tab) => tab.handoff ? [tab.handoff] : []),
    };
  }

  return { connect, disconnect, share, shareEmbedded, embeddedFrames, stop, release, call, tabChanged, frameChanged, stateFor, finishApproval, attachFiles, visualScope, resumeHandoff };
}
