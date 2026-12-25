import { staleRefError } from '../../protocol/errors.js';
import { activatesControl } from './click-navigation.js';
import { clickOutcome, watchActivation } from './click-downloads.js';
import { safeUrl, webUrl } from '../urls.js';
import { withPageOverlaysHidden } from './agent-glow.js';
import { ask } from './approvals.js';
import { artifactSink } from './generated-files.js';
import { assertNoObservedDialog, documentScope, frameScope, mapPoint } from './scopes.js';
import { screenshotChanges } from './screenshot-changes.js';
import { captureSettings, retainScreenshot, screenshotRepresentation } from './screenshot-files.js';
import { clearPicture, getShared, record } from './sessions.js';

const screenshotLifetimeMs = 120_000;
const stalePictureMessage = 'That screenshot is stale or belongs to another tab. Take a new screenshot.';

export function documentLifetime({ documentSignal }, signal) {
  return signal ? AbortSignal.any([documentSignal, signal]) : documentSignal;
}

// The caller's own cancellation, apart from document invalidation, so a click receipt survives navigation.
export function cancellation(signal) {
  return signal ?? new AbortController().signal;
}

export async function pressNative(context, owner, { input: { tabId, ref, key, shift }, signal }) {
  const { nativeInput, tabs, browser, dialogs } = context;
  const cancelSignal = cancellation(signal);
  if (!nativeInput?.keyboard) throw new Error('Native keys are unavailable in this browser.');
  const scope = await documentScope(context, owner, tabId);
  signal = documentLifetime(scope, signal);
  const { origin, documentId, check } = scope;
  const entry = tabs.get(tabId)?.refs.get(ref);
  if (!entry) throw staleRefError();
  if (entry.documentId !== documentId) throw new Error('Native keys are available on main-page controls.');
  const request = { origin, action: 'press', ref, key, native: true };
  const target = await browser.runInPage(tabId, documentId, { ...request, kind: 'inspect' });
  const description = `Press ${shift ? 'Shift+' : ''}${key} on ${target.role} “${target.label}” using native keyboard input`;
  if (!(await ask(context, { owner, tabId, origin, description, signal })))
    throw new Error('Key press declined or cancelled.');
  await check();
  signal?.throwIfAborted();
  assertNoObservedDialog(dialogs, tabId);
  const { role, destination } = target;
  const control = { tabId, action: 'press', key, origin, role, destination };
  const activation = watchActivation(context, control, cancelSignal);
  const probe = (kind) => browser.runInPage(tabId, documentId, { ...request, kind, signature: target.signature });
  try {
    const result = await dispatchNativeKeys(context, {
      tabId,
      signal,
      check,
      key,
      shift,
      prepare: () => probe('key-focus'),
      verify: () => probe('key-verify'),
    });
    record(context, 'activityNativeKey', { origin });
    return { tabId, action: 'press', ...(await clickOutcome(result, activation)) };
  } finally {
    activation.stop();
  }
}

export async function dispatchNativeKeys({ dialogs, nativeInput }, options) {
  const opening = dialogs?.opening(options.tabId);
  try {
    return await nativeInput.keyboard({ ...options, opening });
  } finally {
    opening?.close();
  }
}

export async function screenshot(context, owner, { input, signal }) {
  const { tabId, imageBytes, region, ref, fullPage, selectorFrame } = input;
  const settings = captureSettings(input);
  const { tabs, nativeInput, now, newId } = context;
  const scope = await documentScope(context, owner, tabId);
  const { origin, documentId, check } = scope;
  signal = documentLifetime(scope, signal);
  const state = tabs.get(tabId);
  const target = await screenshotTarget(context, owner, { scope, ref, region, selectorFrame });
  clearPicture(context, state);
  const pictureId = nativeInput?.pointer && !fullPage && !selectorFrame ? newId() : undefined;
  const image = await captureWithoutGlow(context, {
    tabId,
    origin,
    documentId,
    signal,
    imageBytes,
    settings,
    region: target.region,
    elementRef: target.elementRef,
    pictureId,
    fullPage,
  });
  await target.check?.();
  const expiresAt = now() + screenshotLifetimeMs;
  const preview = await approveScreenshot(context, owner, { scope, image, fullPage, region, signal });
  const comparison = await screenshotChanges(context, state, { image, input, scope, owner });
  const file = await retainScreenshot(context, owner, { image, scope: { ...scope, signal }, input });
  await check();
  signal?.throwIfAborted();
  if (comparison.baseline) state.captureBaseline = comparison.baseline;
  const screenshotId = approvedScreenshotId(image, { pictureId, expiresAt }, now);
  if (screenshotId)
    rememberPicture(context, state, {
      image,
      details: { id: screenshotId, documentId, expiresAt, preview, imageBytes, region, elementRef: ref, settings },
    });
  record(context, 'activityScreenshot', { origin });
  return screenshotReceipt(tabId, image, { fullPage, screenshotId, file, comparison });
}

async function approveScreenshot(context, owner, { scope, image, fullPage, region, signal }) {
  const { tabId, origin, check } = scope;
  await check();
  const preview = `data:${image.mimeType};base64,${image.data}`;
  const description = describeScreenshot(image, fullPage, region);
  const approved = await ask(context, { owner, tabId, origin, description, preview, signal });
  if (!approved || signal?.aborted) throw new Error('Screenshot sharing was declined or cancelled.');
  await check();
  signal?.throwIfAborted();
  return preview;
}

async function screenshotTarget(context, owner, { scope, ref, region, selectorFrame }) {
  if (selectorFrame) return embeddedScreenshot(context, owner, { scope, ref });
  assertScreenshotReference(context.tabs.get(scope.tabId), ref, scope.documentId);
  return { elementRef: ref, region };
}

async function embeddedScreenshot(context, owner, { scope, ref }) {
  const { tabId } = scope;
  const frame = await frameScope(context, owner, {
    tabId,
    target: context.tabs.get(tabId).refs.get(ref),
    preparedScope: scope,
  });
  const getRegion = async () => {
    const { selection } = await context.browser.runInPage(tabId, frame.documentId, {
      kind: 'embedded-capture-selection',
      origin: frame.origin,
      elementRef: ref,
    });
    return embeddedRegion(context, frame, selection);
  };
  const region = await getRegion();
  return {
    region,
    async check() {
      if (JSON.stringify(region) !== JSON.stringify(await getRegion())) {
        throw new Error('The embedded screenshot element moved. Try again.');
      }
    },
  };
}

async function embeddedRegion(context, frame, { x, y, width, height }) {
  // Probe the first and last pixel inside the crop, since frame hit tests reject points on the far edge.
  const start = await mapPoint(context, frame, { x, y });
  const end = await mapPoint(context, frame, { x: x + width - 1, y: y + height - 1 });
  const left = Math.floor(start.x);
  const top = Math.floor(start.y);
  return { x: left, y: top, width: Math.ceil(end.x + 1) - left, height: Math.ceil(end.y + 1) - top };
}

function captureWithoutGlow(context, target) {
  return withPageOverlaysHidden(context, target.tabId, () => context.capture.screenshot(target));
}

function assertScreenshotReference(state, ref, documentId) {
  const entry = ref && state.refs.get(ref);
  if (ref && entry?.documentId !== documentId)
    throw new Error('Take a fresh snapshot and choose a main-page element for the screenshot.');
}

function approvedScreenshotId(image, { pictureId, expiresAt }, now) {
  return image.pointerReady && pictureId && now() < expiresAt ? pictureId : undefined;
}

function screenshotReceipt(tabId, image, { fullPage, screenshotId, file, comparison }) {
  return {
    tabId,
    regionsMasked: image.regionsMasked,
    ...screenshotRepresentation(image, file, comparison.image),
    viewport: image.viewport,
    region: image.region,
    ...(fullPage && { fullPage: true, documentSize: image.documentSize }),
    ...(image.target && { target: image.target, untrustedPageContent: true }),
    ...(screenshotId && { screenshotId }),
    ...(comparison.changes && { changes: comparison.changes }),
    image: { mimeType: image.mimeType, data: comparison.image?.data ?? image.data },
  };
}

function describeScreenshot(image, fullPage, region) {
  if (fullPage) return 'Share this masked full-page screenshot with the session?';
  if (image.target) return `Share a masked screenshot of ${image.target.role} “${image.target.label}”?`;
  if (region) return 'Share this masked screenshot region with the session?';
  return 'Share this masked screenshot with the session?';
}

function rememberPicture(context, state, { details, image }) {
  const { setTimer, now } = context;
  const picture = { ...details, data: image.data, bounds: image.region ?? { x: 0, y: 0, ...image.viewport } };
  picture.timer = setTimer(() => {
    if (state.picture === picture) clearPicture(context, state);
  }, picture.expiresAt - now());
  picture.timer.unref?.();
  state.picture = picture;
}

function pictureHit(browser, { tabId, documentId, origin }, pictureId) {
  return (point, otherPoint, slot) =>
    browser.runInPage(tabId, documentId, { kind: 'picture-point', origin, pictureId, point, otherPoint, slot });
}

export function pointerDialogOpening(dialogs, tabId) {
  if (!dialogs) return;
  return () => {
    assertNoObservedDialog(dialogs, tabId);
    return dialogs.opening(tabId);
  };
}

export async function pointAtPicture(
  context,
  owner,
  { input: { tabId, screenshotId, gesture, point, end, modifiers }, signal },
) {
  const { nativeInput, tabs, now, browser, dialogs } = context;
  if (!nativeInput?.pointer) throw new Error('Screenshot pointer actions are unavailable in this browser.');
  const scope = await documentScope(context, owner, tabId);
  const cancelSignal = cancellation(signal);
  signal = documentLifetime(scope, signal);
  const state = tabs.get(tabId);
  const picture = state.picture;
  assertPictureCurrent(picture, { screenshotId, documentId: scope.documentId }, now);
  const { bounds } = picture;
  const points = pointerPoints(point, end, bounds);
  async function check() {
    await scope.check();
    if (state.picture !== picture || now() >= picture.expiresAt) throw new Error(stalePictureMessage);
  }
  const control = { tabId, action: gesture, origin: scope.origin };
  const activation = watchPointerActivation(context, control, { modifiers, signal: cancelSignal });
  try {
    const receipt = await pointerReceipt(nativeInput, activation, {
      tabId,
      signal,
      cancelSignal,
      check,
      ...pictureTargets(browser, scope, { screenshotId, point, end }),
      gesture: activatesControl(control) || gesture === 'right' ? gesture : undefined,
      ...(modifiers && { modifiers }),
      dialogOpening: pointerDialogOpening(dialogs, tabId),
      approve: approvePicturePointer.bind(null, context, {
        owner,
        scope,
        picture,
        bounds,
        gesture,
        points,
        check,
        signal,
      }),
    });
    record(context, 'activityScreenshotPointer', { origin: scope.origin });
    return { tabId, ...receipt };
  } finally {
    if (state.picture === picture) clearPicture(context, state);
  }
}

function pictureTargets(browser, scope, { screenshotId, point, end }) {
  const hit = pictureHit(browser, scope, screenshotId);
  const start = () => hit(point, end, 'start');
  return { start, end: end && (() => hit(end, point, 'end')), checkMotion: end && start };
}

function assertPictureCurrent(picture, { screenshotId, documentId }, now) {
  if (picture?.id !== screenshotId || picture.documentId !== documentId || now() >= picture.expiresAt) {
    throw new Error(stalePictureMessage);
  }
}

function pointerPoints(point, end, bounds) {
  const points = [point, end].filter(Boolean);
  if (
    points.some(
      ({ x, y }) => x < bounds.x || y < bounds.y || x >= bounds.x + bounds.width || y >= bounds.y + bounds.height,
    )
  ) {
    throw new Error('Choose points inside the approved screenshot region.');
  }
  return points;
}

async function approvePicturePointer(
  context,
  { owner, scope, picture, bounds, gesture, points, check, signal },
  { start, end: finish, session, captureImage },
) {
  const { tabId } = scope;
  const verifyImage = () =>
    checkPictureImage(context, { scope, picture, bounds, check, signal, session, captureImage });
  await verifyImage();
  const verb = {
    click: 'Click',
    double: 'Double-click',
    right: 'Right-click',
    middle: 'Middle-click',
    hover: 'Hover over',
    drag: 'Drag',
  }[gesture];
  const label = ({ x, y, role, label }) => `${role} “${label}” at (${x}, ${y})`;
  const description = `${verb} ${label(start)}${finish ? ` onto ${label(finish)}` : ''}`;
  const markers = points.map(({ x, y }) => ({
    x: (x - bounds.x) / bounds.width,
    y: (y - bounds.y) / bounds.height,
  }));
  if (
    !(await ask(context, {
      owner,
      tabId,
      origin: scope.origin,
      description,
      preview: picture.preview,
      points: markers,
      signal,
    }))
  ) {
    throw new Error('Pointer action declined or cancelled.');
  }
  signal?.throwIfAborted();
  await check();
  assertNoObservedDialog(context.dialogs, tabId);
  await verifyImage();
}

async function checkPictureImage(context, { scope, picture, bounds, check, signal, session, captureImage }) {
  const { tabId } = scope;
  const currentImage = await captureImage(() =>
    captureWithoutGlow(context, {
      tabId,
      origin: scope.origin,
      documentId: scope.documentId,
      signal,
      imageBytes: picture.imageBytes,
      ...(picture.settings && { settings: { ...picture.settings, compare: false, retain: false } }),
      region: picture.region,
      elementRef: picture.elementRef,
      session,
    }),
  );
  if (
    currentImage.data !== picture.data ||
    (picture.elementRef && JSON.stringify(currentImage.region) !== JSON.stringify(bounds))
  ) {
    throw new Error('The visible screenshot changed. Take a new screenshot.');
  }
  await check();
}

function describePointer({ action, start, end, holdMs }) {
  if (end) {
    const destinationSite = end.origin !== start.origin ? ` on ${end.origin}` : '';
    return `Drag “${start.label}” onto “${end.label}”${destinationSite}`;
  }
  if (holdMs) return `Press and hold “${start.label}” for ${holdMs} ms`;
  const verb = {
    click: 'Click',
    double: 'Double-click',
    right: 'Right-click',
    middle: 'Middle-click',
    hover: 'Hover over',
  }[action];
  return `${verb} “${start.label}”`;
}

export async function movePointer(context, owner, { name, input, signal }) {
  const { tabId, ref, targetRef, holdMs, modifiers, gesture = (holdMs || modifiers) && 'click' } = input;
  const { nativeInput, dialogs } = context;
  const scope = await documentScope(context, owner, tabId);
  const cancelSignal = cancellation(signal);
  signal = documentLifetime(scope, signal);
  const action = gesture ?? (name === 'browser_drag' ? 'drag' : 'hover');
  const start = await locatePointerTarget(context, scope, { owner, ref, action });
  const end = targetRef ? await locatePointerTarget(context, scope, { owner, ref: targetRef, action }) : undefined;
  const description = describePointer({ action, start, end, holdMs });
  if (!(await ask(context, { owner, tabId, origin: start.origin, description, signal })))
    throw new Error('Pointer action declined or cancelled.');
  await scope.check();
  signal?.throwIfAborted();
  const { origin, role, destination } = start;
  const activation = watchActivation(context, { tabId, action, origin, role, destination }, cancelSignal);
  const receipt = await pointerReceipt(nativeInput, activation, {
    tabId,
    signal,
    cancelSignal,
    check: scope.check,
    start: start.point,
    end: end?.point,
    targetRef: ref,
    gesture,
    ...(modifiers && { modifiers }),
    holdMs,
    dialogOpening: pointerDialogOpening(dialogs, tabId),
  });
  record(context, 'activityPointer', { origin: scope.origin });
  return { tabId, ...receipt };
}

export function watchPointerActivation(context, control, { modifiers, signal }) {
  // The modified gestures can open background tabs even if the page's own URL is unchanged.
  if (control.action === 'middle' || modifiers?.length) return watchActivation(context, control, signal);
}

export async function pointerReceipt(nativeInput, activation, request) {
  try {
    const result = await nativeInput.pointer(request);
    return activation ? await clickOutcome(result, activation) : result;
  } finally {
    activation?.stop();
  }
}

async function locatePointerTarget(context, scope, { owner, ref, action }) {
  const { browser, tabs } = context;
  const { tabId } = scope;
  const entry = tabs.get(tabId)?.refs.get(ref);
  if (!entry) throw staleRefError();
  const frame = entry.embedded
    ? await frameScope(context, owner, { tabId, target: entry, preparedScope: scope })
    : undefined;
  const input = { origin: entry.origin, ref, action };
  const target = await browser.runInPage(tabId, entry.documentId, { ...input, kind: 'pointer-inspect' });
  return {
    label: target.label,
    role: target.role,
    destination: target.destination,
    origin: entry.site,
    point: async (reveal) => {
      await frame?.check(true);
      const local = await browser.runInPage(tabId, entry.documentId, {
        ...input,
        kind: 'pointer-point',
        signature: target.signature,
        reveal,
        frameLocal: Boolean(frame),
      });
      return frame ? mapPoint(context, frame, local) : local;
    },
  };
}

export async function manageDialog(context, owner, { input: { tabId, action, text }, signal }) {
  const { dialogs } = context;
  const { url } = await getShared(context, owner, tabId);
  if (action === 'status') return { tabId, ...dialogs.status(tabId) };
  if (action === 'stop') {
    await dialogs.stop(tabId);
    return { tabId, watching: false };
  }
  const scope = await documentScope(context, owner, tabId);
  if (action === 'watch') {
    // A load that has only started can still open a leave prompt in the current page.
    const lifetime = documentLifetime({ documentSignal: scope.pageSignal }, signal);
    return { tabId, ...(await dialogs.watch({ ...scope, signal: lifetime })) };
  }
  const dialog = dialogs.observed(tabId);
  if (!dialog) throw new Error('There is no observed dialog in this tab.');
  if (dialog.manual) throw new Error('Handle this dialog directly in Chrome.');
  const accept = action === 'accept';
  const description = `${accept ? 'Accept' : 'Dismiss'} ${dialog.type} “${dialog.message}”${text ? ` with “${text.slice(0, 180)}”` : ''}`;
  if (!(await ask(context, { owner, tabId, origin: url.origin, description, signal })))
    throw new Error('Dialog action declined or cancelled.');
  await scope.check();
  signal?.throwIfAborted();
  const receipt = await dialogs.respond(tabId, dialog.id, { accept, input: text });
  record(context, 'activityDialog', { origin: url.origin });
  return { tabId, ...receipt };
}

export async function exportPage(
  context,
  owner,
  { name, input: { tabId, url, durationMs, detail, startOnly }, signal },
) {
  const { diagnostics, files } = context;
  const scope = await documentScope(context, owner, tabId);
  if (name === 'browser_diagnostics') {
    if (detail) {
      if (
        !(await ask(context, {
          owner,
          tabId,
          origin: scope.origin,
          description: 'Share individual console and network timing and status events?',
          signal,
        }))
      ) {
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
  const description = describeSave(download, file, scope);
  if (!(await ask(context, { owner, tabId, origin: scope.origin, description, signal })))
    throw new Error('Save declined or cancelled.');
  await scope.check();
  signal?.throwIfAborted();
  const artifact = artifactSink(context, owner, { tabId });
  const receipt = download
    ? await downloadForTab(context, scope, { signal, url: file.href, startOnly, artifact })
    : await withPageOverlaysHidden(context, tabId, () => files.exportPdf({ ...scope, signal, artifact }));
  record(context, download ? 'activityFileSave' : 'activityPdfSave', { origin: scope.origin });
  return { tabId, ...receipt };
}

async function downloadForTab({ files, tabs }, scope, { signal, url, startOnly, artifact }) {
  const state = tabs.get(scope.tabId);
  const receipt = await files.download({ ...scope, signal, url, artifact, ...(startOnly && { startOnly }) });
  if (Number.isInteger(receipt.downloadId)) state.downloadIds.add(receipt.downloadId);
  return receipt;
}

function describeSave(download, file, scope) {
  if (!download) return `Save a PDF of ${safeUrl(scope.href)}`;
  if (!file || file.hash) throw new Error('Download URLs must use HTTP(S) and omit fragments.');
  return `Save the file from ${safeUrl(file.href)}${file.search ? ' (includes query parameters)' : ''}`;
}
