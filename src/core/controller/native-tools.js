import { staleRefError } from '../../protocol/errors.js';
import { activatesControl } from './click-navigation.js';
import { clickOutcome, watchActivation } from './click-downloads.js';
import { pointThroughFrames } from './embedded-frames.js';
import { webUrl } from '../urls.js';
import { withPageOverlaysHidden } from './agent-glow.js';
import { artifactSink } from './generated-files.js';
import { assertNoObservedDialog, documentScope, frameScope, mapPoint, referenceScope } from './scopes.js';
import { screenshotChanges } from './screenshot-changes.js';
import { captureSettings, retainScreenshot, screenshotRepresentation } from './screenshot-files.js';
import { clearPicture, getShared, record } from './sessions.js';
import { recordStep } from './workflow-step.js';

const stalePictureMessage = 'That screenshot is stale or belongs to another tab. Take a new screenshot.';

export function documentLifetime({ documentSignal }, signal) {
  return signal ? AbortSignal.any([documentSignal, signal]) : documentSignal;
}

// The caller's own cancellation, apart from document invalidation, so a click receipt survives navigation.
export function cancellation(signal) {
  return signal ?? new AbortController().signal;
}

export async function pressNative(context, owner, { input, signal }) {
  const { tabId, ref, key, shift } = input;
  const { nativeInput, browser, dialogs } = context;

  const cancelSignal = cancellation(signal);
  if (!nativeInput?.keyboard) throw new Error('Native keys are unavailable in this browser.');
  const { main, entry, scope } = await referenceScope(context, owner, { tabId, ref });
  signal = documentLifetime(main, signal);
  const { documentId, check } = scope;
  const { origin } = entry;
  const request = { origin, action: 'press', ref, key, native: true };
  const target = await browser.runInPage(tabId, documentId, { ...request, kind: 'inspect' });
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
      frameId: scope.frameId,
      prepare: () => probe('key-focus'),
      verify: () => probe('key-verify'),
    });
    record(context, 'activityNativeKey', { origin: entry.site });
    const receipt = await clickOutcome(result, activation);
    // Trusted Enter and Space reach the page recorder as the clicks they cause.
    if (!['Enter', 'Space'].includes(key))
      recordStep(context, { tabId, action: 'press', entry, target, url: new URL(main.href), args: input, result });
    return { tabId, action: 'press', ...receipt };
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
  const { tabId, imageBytes, region, ref, fullPage, selectorFrame, maskRefs } = input;
  const settings = captureSettings(input);
  const { tabs, nativeInput, newId } = context;
  const scope = await documentScope(context, owner, tabId);
  const { origin, documentId, check } = scope;
  signal = documentLifetime(scope, signal);
  const state = tabs.get(tabId);
  const target = await screenshotTarget(context, owner, { scope, ref, region, selectorFrame });
  const masks = screenshotMasks(scope, maskRefs);
  clearPicture(state);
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
    maskRefs: masks,
  });
  await target.check?.();
  await check();
  signal.throwIfAborted();
  const comparison = await screenshotChanges(context, state, { image, input, scope, owner });
  const file = await retainScreenshot(context, owner, { image, scope: { ...scope, signal }, input });
  await check();
  signal?.throwIfAborted();
  if (comparison.baseline) state.captureBaseline = comparison.baseline;
  const screenshotId = image.pointerReady ? pictureId : undefined;
  if (screenshotId)
    rememberPicture(state, {
      image,
      details: { id: screenshotId, documentId },
    });
  record(context, 'activityScreenshot', { origin });
  return screenshotReceipt(tabId, image, { fullPage, screenshotId, file, comparison });
}

function screenshotMasks(scope, maskRefs) {
  if (!maskRefs?.length) return undefined;
  const refs = scope.references();
  const documents = new Map();
  for (const ref of maskRefs) {
    const entry = refs.get(ref);
    if (!entry) throw staleRefError();
    const list = documents.get(entry.documentId) ?? new Set();
    list.add(ref);
    documents.set(entry.documentId, list);
  }
  return documents;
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
    ...(image.warning && { warning: image.warning }),
    ...(comparison.changes && { changes: comparison.changes }),
    image: { mimeType: image.mimeType, data: comparison.image?.data ?? image.data },
  };
}

function rememberPicture(state, { details, image }) {
  state.picture = { ...details, bounds: image.region ?? { x: 0, y: 0, ...image.viewport } };
}

// A hover presses nothing, so it asks before no delete.
function pictureHit(browser, { scope, clicks }, pictureId) {
  const { tabId, documentId, origin } = scope;
  const operation = { kind: 'picture-point', origin, pictureId, ...(!clicks && { passive: true }) };
  return (point) => browser.runInPage(tabId, documentId, { ...operation, point });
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
  const { nativeInput, tabs, dialogs } = context;
  if (!nativeInput?.pointer) throw new Error('Screenshot pointer actions are unavailable in this browser.');
  const scope = await documentScope(context, owner, tabId);
  const cancelSignal = cancellation(signal);
  signal = documentLifetime(scope, signal);
  const state = tabs.get(tabId);
  const picture = state.picture;
  assertPictureCurrent(picture, { screenshotId, documentId: scope.documentId });
  const { bounds } = picture;
  assertPointsInside([point, end].filter(Boolean), bounds);
  const { check } = scope;
  const control = { tabId, action: gesture, origin: scope.origin };
  const activation = watchPointerActivation(context, control, { modifiers, signal: cancelSignal });
  // The screenshot stays usable: the page refuses it once the document, viewport or scroll position changes.
  const receipt = await pointerReceipt(nativeInput, activation, {
    tabId,
    signal,
    cancelSignal,
    check,
    ...pictureTargets(context, { owner, scope, signal, clicks: gesture !== 'hover' }, { screenshotId, point, end }),
    gesture: activatesControl(control) || gesture === 'right' ? gesture : undefined,
    ...(modifiers && { modifiers }),
    dialogOpening: pointerDialogOpening(dialogs, tabId),
    fromScreenshot: true,
  });
  record(context, 'activityScreenshotPointer', { origin: scope.origin });
  return { tabId, ...receipt };
}

function pictureTargets(context, request, { screenshotId, point, end }) {
  const hit = pointThroughFrames(context, request, pictureHit(context.browser, request, screenshotId));
  const start = () => hit(point);
  return { start, end: end && (() => hit(end)), checkMotion: end && start };
}

function assertPictureCurrent(picture, { screenshotId, documentId }) {
  if (picture?.id !== screenshotId || picture.documentId !== documentId) {
    throw new Error(stalePictureMessage);
  }
}

function assertPointsInside(points, bounds) {
  if (
    points.some(
      ({ x, y }) => x < bounds.x || y < bounds.y || x >= bounds.x + bounds.width || y >= bounds.y + bounds.height,
    )
  ) {
    throw new Error('Choose points inside the screenshot region.');
  }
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
      await scope.check();
      signal?.throwIfAborted();
    }
    const sample = await diagnostics({ ...scope, signal, durationMs, detail });
    await scope.check();
    return { tabId, ...sample };
  }
  const download = name === 'browser_download';
  const file = url && webUrl(url);
  if (download) assertDownloadUrl(file);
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

function assertDownloadUrl(file) {
  if (!file) throw new Error('Download requires a URL the browser allows.');
}
