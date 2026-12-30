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

// Each row's before positions, last first, so that one after row cannot match twice in an increasing sequence.
function rowPositions(rows) {
  const positions = new Map();
  for (let index = rows.length - 1; index >= 0; index--) {
    const matches = positions.get(rows[index]) ?? [];
    matches.push(index);
    positions.set(rows[index], matches);
  }
  return positions;
}

// The longest run of unchanged rows that is in order in both reads. Every equal pair is a candidate: many rows look
// alike, and pairing them by occurrence would make one new row shift all later pairs and report them as changes.
function orderedMatches(before, after) {
  const positions = rowPositions(before.map((entry) => JSON.stringify(entry)));
  const tails = [];
  for (const [at, entry] of after.entries()) {
    for (const from of positions.get(JSON.stringify(entry)) ?? []) {
      const rank = matchRank(tails, from);
      tails[rank] = { at, from, previous: tails[rank - 1] };
    }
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
  if (deleteCount || nodes.length) changes.push({ index, deleteCount, nodes });
}

export function diffTree(before, after) {
  const changes = [];
  let from = 0;
  let index = 0;
  for (const { at, from: match } of orderedMatches(before, after)) {
    spliceTree(changes, { index, deleteCount: match - from, nodes: after.slice(index, at) });
    from = match + 1;
    index = at + 1;
  }
  spliceTree(changes, { index, deleteCount: before.length - from, nodes: after.slice(index) });
  return changes;
}
