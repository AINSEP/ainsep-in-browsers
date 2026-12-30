import { BrowserToolError, staleRefError, toolFailures } from '../../protocol/errors.js';
import { maxMessageBytes } from '../../protocol/tools.js';
import { encodedSize, fitEncoded } from '../bounded-text.js';
import { documentScope, frameScope, mapObservationOrigin, observationTargets } from './scopes.js';

// Allow room for the document and frame URLs alongside the tree, which the companion encodes twice.
const treeBudget = 160 * 1024;
// Leave room for the MCP envelope, caller ID, continuation cursor and fixed result fields.
const metadataBudget = maxMessageBytes - treeBudget - 1024;
// Cursors belong to the references they were read with, and expire when a tab replaces those.
const treeCursors = new WeakMap();

export async function readPage(context, owner, { input, signal }) {
  const { browser, tabs, newId } = context;
  const { tabId } = input;
  const main = await documentScope(context, owner, tabId);
  const state = tabs.get(tabId);
  const plan = await readPlan(browser, { input, main, state });
  const { target } = plan;
  const scope = await treeScope(context, owner, { main, target });
  const id = newId();
  const { refs, nextOffset, ...read } = await readTree(browser, scope, {
    id,
    plan,
    signal: signal ? AbortSignal.any([signal, main.documentSignal]) : main.documentSignal,
  });
  await scope.check();
  const coordinateSpace = plan.boxes && (await placeBoxes(context, scope, read.tree));
  for (const ref of refs) state.refs.set(ref, { ...target, stable: true });
  const next = nextTreePage(plan, { id, nextOffset });
  if (next) keepCursor(state.refs, next);
  const reply = treeReply({ tabId, read, target }, { next, frames: plan.frames, coordinateSpace });
  if (plan.source !== 'engine') return reply;
  return { ...reply, source: 'engine', refSupport: 'Only nodes with a ref can be used with tools that take a ref.' };
}

async function readTree(browser, scope, { id, plan, signal }) {
  const { frameId, documentId, origin } = plan.target;
  const operation = treeOperation({ id, plan });
  if (plan.source !== 'engine' || plan.cursor) return browser.runInPage(scope.tabId, documentId, operation);
  if (!browser.readAccessibilityTree)
    throw new BrowserToolError(
      'The browser engine accessibility tree is unavailable in this browser. Use source dom.',
      toolFailures.unsupportedCapability,
    );
  return browser.readAccessibilityTree({ tabId: scope.tabId, documentId, frameId, origin, signal }, operation);
}

function keepCursor(refs, next) {
  const cursors = treeCursors.get(refs) ?? new Map();
  treeCursors.set(refs, cursors.set(next.token, next));
}

function treeScope(context, owner, { main, target }) {
  if (target.documentId === main.documentId) return main;
  return frameScope(context, owner, {
    tabId: main.tabId,
    target,
    preparedScope: main,
  });
}

function nextTreePage(plan, { id, nextOffset }) {
  const { target, remaining, filter, depth, boxes, source } = plan;
  if (nextOffset !== undefined) {
    const readId = plan.cursor?.id ?? id;
    return {
      token: `${id}:${nextOffset}`,
      target,
      remaining,
      filter,
      depth,
      boxes,
      source,
      cursor: { id: readId, offset: nextOffset },
    };
  }
  const [next, ...rest] = remaining;
  // A positive offset is required by the cursor format. This token starts a fresh frame read.
  if (next) return { token: `${id}:1`, target: next, remaining: rest, filter, depth, boxes, source };
}

function boxNumber(value) {
  // Subpixel layout coordinates stay precise but avoid long floating-point tails.
  return Math.round(value * 100) / 100;
}

// The page tree is still useful when a frame is hidden, transformed or inside a frame the agent cannot read,
// so its boxes then stay relative to the frame and the reply says so.
async function placeBoxes(context, scope, tree) {
  let origin;
  try {
    origin = await mapObservationOrigin(context, scope);
  } catch {
    await scope.check();
    return 'frame-css';
  }
  translateBoxes(tree, origin);
  return 'viewport-css';
}

function translateBoxes(nodes, origin) {
  for (const node of nodes) {
    if (node.box) node.box = { ...node.box, x: boxNumber(node.box.x + origin.x), y: boxNumber(node.box.y + origin.y) };
    if (node.children) translateBoxes(node.children, origin);
  }
}

function replyBytes(value) {
  return encodedSize(value) + encodedSize(JSON.stringify(value));
}

function treeReply({ tabId, read, target }, { next, frames, coordinateSpace }) {
  return {
    tabId,
    untrustedPageContent: true,
    ...read,
    ...(next && { nextCursor: next.token }),
    ...treeMetadata(target.url, frames),
    ...(coordinateSpace && { coordinateSpace }),
    frameId: target.frameId,
  };
}

function treeMetadata(url, frames) {
  /** @type {{url: string, frames?: {frameId: number, url: string}[], truncated?: boolean}} */
  const header = { url, ...(frames && { frames: [] }) };
  if (replyBytes(header) > metadataBudget) {
    // The escaped text copy can take up to twice the size of the first encoding.
    header.url = fitEncoded(url, Math.floor(metadataBudget / 3)).text;
    header.truncated = true;
  }
  if (frames) addFrameMetadata(header, frames);
  return header;
}

function addFrameMetadata(header, frames) {
  let remaining = metadataBudget - replyBytes(header);
  for (const frame of frames) {
    // Each array separator appears in both JSON copies.
    remaining -= replyBytes(frame) + 2;
    if (remaining < 0) {
      header.truncated = true;
      return;
    }
    header.frames.push(frame);
  }
}

async function readPlan(browser, { input, main, state }) {
  if (input.cursor) return cursorPlan(state, input.cursor);
  const targets = await observationTargets(browser, main);
  const { ref, frameId, filter = 'all', depth, includeBoxes, source } = input;
  const target = locateTreeTarget(targets, { state, ref, frameId });
  const wholePage = ref === undefined && frameId === undefined;
  const remaining = wholePage ? targets.slice(1) : [];
  return {
    target,
    ref,
    source,
    filter,
    depth,
    boxes: includeBoxes === true,
    remaining,
    ...(wholePage && { frames: remaining.map(({ frameId, url }) => ({ frameId, url })) }),
  };
}

function cursorPlan(state, cursor) {
  const read = treeCursors.get(state.refs)?.get(cursor);
  if (!read) {
    throw new Error('This page read expired. Read the page again without a cursor.');
  }
  return read;
}

function locateTreeTarget(targets, { state, ref, frameId }) {
  if (ref) {
    const entry = state.refs.get(ref);
    if (!entry) throw staleRefError();
    const target = targets.find(({ documentId }) => documentId === entry.documentId);
    if (!target) throw new Error('The frame is no longer readable.');
    return target;
  }
  const target = targets.find((candidate) => candidate.frameId === (frameId ?? 0));
  if (!target) throw new Error('The frame is no longer readable.');
  return target;
}

function treeOperation({ id, plan }) {
  return {
    kind: 'read-tree',
    budget: treeBudget,
    origin: plan.target.origin,
    snapshotId: id,
    filter: plan.filter,
    ...(plan.depth && { depth: plan.depth }),
    ...(plan.boxes && { boxes: true }),
    ...(plan.ref && { ref: plan.ref }),
    ...(plan.cursor && { cursor: plan.cursor }),
  };
}
