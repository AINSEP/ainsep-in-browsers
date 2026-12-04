import { maxMessageBytes } from '../../protocol/tools.js';
import { encodedSize, fitEncoded } from '../bounded-text.js';
import { frameChain } from '../frame-chain.js';
import { webUrl } from '../urls.js';
import { allowedFrame, documentScope, frameScope } from './scopes.js';

// Allow room for the document and frame URLs alongside the tree, which the companion encodes twice.
const treeBudget = 160 * 1024;
// Leave room for the MCP envelope, caller ID, continuation cursor and fixed result fields.
const metadataBudget = maxMessageBytes - treeBudget - 1024;

export async function readPage(context, owner, { input }) {
  const { browser, tabs, newId } = context;
  const { tabId } = input;
  const main = await documentScope(context, owner, tabId);
  const state = tabs.get(tabId);
  const plan = await readPlan(context, owner, { input, main, state });
  const { target } = plan;
  const scope =
    plan.scope ?? (target.embedded ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main);
  const id = newId();
  const { refs, ...read } = await browser.runInPage(tabId, target.documentId, treeOperation(input, { id, plan }));
  await scope.check();
  registerRefs(state.refs, refs, plan);
  const readId = plan.cursor?.id ?? id;
  state.treeRead = { id: readId, target, refs: state.refs };
  const frames = (await browser.frames(tabId)) ?? [];
  return treeReply({ tabId, read, frames }, { readId, plan, state });
}

function registerRefs(
  registry,
  refs,
  /** @type {{target: import('./scopes.js').FrameTarget, cursor?: {id: string, offset: number}}} */ { target, cursor },
) {
  if (!cursor) {
    for (const [ref, entry] of registry) {
      if (entry.tree && entry.documentId === target.documentId) registry.delete(ref);
    }
  }
  for (const ref of refs) registry.set(ref, { ...target, tree: true });
}

function replyBytes(value) {
  return encodedSize(value) + encodedSize(JSON.stringify(value));
}

function treeReply({ tabId, read, frames }, { readId, plan, state }) {
  const { nextOffset, ...page } = read;
  const { documentId } = plan.target;
  const url = frames.find((frame) => frame.documentId === documentId)?.url ?? '';
  const metadata = treeMetadata(url, plan.listFrames && readableFrames(frames, state, documentId));
  return {
    tabId,
    untrustedPageContent: true,
    ...page,
    ...(nextOffset !== undefined && { nextCursor: `${readId}:${nextOffset}` }),
    ...metadata,
  };
}

function treeMetadata(url, frames) {
  /** @type {{url: string, frames?: ReturnType<typeof readableFrames>, truncated?: boolean}} */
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

async function readPlan(context, owner, { input, main, state }) {
  if (input.cursor) return cursorPlan(state, input.cursor);
  if (input.ref) return refPlan(state, input.ref);
  if (Object.hasOwn(input, 'frameId')) return framePlan(context, owner, { input, main });
  const target = { documentId: main.documentId, frameId: 0, origin: main.origin, embedded: false };
  return { target, listFrames: true };
}

function cursorPlan(state, cursor) {
  const [id, offset] = cursor.split(':');
  const read = state.treeRead;
  if (read?.id !== id || read.refs !== state.refs) {
    throw new Error('This page read expired. Read the page again without a cursor.');
  }
  return { target: read.target, cursor: { id, offset: Number(offset) } };
}

function refPlan(state, ref) {
  const entry = state.refs.get(ref);
  if (!entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
  const { documentId, frameId, origin, embedded } = entry;
  return { target: { documentId, frameId, origin, embedded }, ref };
}

async function framePlan(context, owner, { input, main }) {
  const { tabId, frameId } = input;
  const scope = await frameScope(context, owner, { tabId, target: { frameId }, preparedScope: main });
  const chain = await scope.check();
  const embedded = chain.some((frame) => webUrl(frame.url)?.origin !== main.origin);
  return { target: { documentId: scope.documentId, frameId, origin: scope.origin, embedded }, scope };
}

function treeOperation(input, { id, plan }) {
  return {
    kind: 'read-tree',
    budget: treeBudget,
    origin: plan.target.origin,
    snapshotId: id,
    filter: input.filter ?? 'all',
    ...(input.depth && { depth: input.depth }),
    ...(plan.ref && { ref: plan.ref }),
    ...(plan.cursor && { cursor: plan.cursor }),
  };
}

function readableFrames(frames, state, documentId) {
  const readable = [];
  for (const frame of frames) {
    if (!frame.documentId || frame.documentId === documentId) continue;
    const root = frameChain(frames, frame.documentId).at(-1);
    if (root?.documentId === documentId && allowedFrame(state, frame, root)) {
      readable.push({ frameId: frame.frameId, url: frame.url });
    }
  }
  return readable;
}
