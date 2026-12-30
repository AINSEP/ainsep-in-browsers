import { BrowserToolError, toolFailures } from '../../protocol/errors.js';

// A reply can hold a full page of nodes. Match the page probe's retained-read count.
const retainedReads = 16;
const revisions = new WeakMap();

export function expiredTreeRead() {
  return new BrowserToolError(
    'This page read expired. Read the page again without since.',
    toolFailures.pageReadExpired,
  );
}

export function treeRevision(refs, { since, main }) {
  const revision = revisions.get(refs)?.get(since);
  if (!revision || revision.documentId !== main.documentId || revision.href !== main.href) throw expiredTreeRead();
  return revision;
}

export function saveTreeRevision(refs, id, revision) {
  const reads = revisions.get(refs) ?? new Map();
  reads.set(id, revision);
  if (reads.size > retainedReads) reads.delete(reads.keys().next().value);
  revisions.set(refs, reads);
}

export function flattenTree(tree, depth = 0, entries = []) {
  for (const { children, ...node } of tree) {
    entries.push({ depth, node });
    if (children) flattenTree(children, depth + 1, entries);
  }
  return entries;
}

function treeIdentity({ node }) {
  // References keep changed control names aligned. Other nodes align in order by role and name.
  return node.ref ?? JSON.stringify([node.role, node.name, node.continued]);
}

function nodePositions(entries) {
  const positions = new Map();
  for (let index = entries.length - 1; index >= 0; index--) {
    const key = treeIdentity(entries[index]);
    const matches = positions.get(key) ?? [];
    matches.push(index);
    positions.set(key, matches);
  }
  return positions;
}

function orderedMatches(before, after) {
  const positions = nodePositions(before);
  const tails = [];
  for (const [at, entry] of after.entries()) {
    const from = positions.get(treeIdentity(entry))?.pop();
    if (from === undefined) continue;
    const rank = matchRank(tails, from);
    tails[rank] = { at, from, previous: tails[rank - 1] };
  }
  const ordered = [];
  for (let match = tails.at(-1); match; match = match.previous) ordered.push(match);
  return ordered.reverse();
}

// Keep the longest sequence that is still in order. Inserting a node at the front can keep every old node.
function matchRank(tails, from) {
  let lower = 0;
  let upper = tails.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (tails[middle].from < from) lower = middle + 1;
    else upper = middle;
  }
  return lower;
}

function spliceTree(changes, { index, deleteCount, nodes }) {
  if (!deleteCount && !nodes.length) return;
  const last = changes.at(-1);
  if (last && last.index + last.nodes.length === index) {
    last.deleteCount += deleteCount;
    last.nodes.push(...nodes);
  } else {
    changes.push({ index, deleteCount, nodes });
  }
}

export function diffTree(before, after) {
  const changes = [];
  let from = 0;
  let index = 0;
  for (const { at, from: match } of orderedMatches(before, after)) {
    const entry = after[at];
    spliceTree(changes, { index, deleteCount: match - from, nodes: after.slice(index, at) });
    if (JSON.stringify(before[match]) !== JSON.stringify(entry)) {
      spliceTree(changes, { index: at, deleteCount: 1, nodes: [entry] });
    }
    from = match + 1;
    index = at + 1;
  }
  spliceTree(changes, { index, deleteCount: before.length - from, nodes: after.slice(index) });
  return changes;
}
