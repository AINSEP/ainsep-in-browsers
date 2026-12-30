import { BrowserToolError, toolFailures } from '../../protocol/errors.js';

// A reply can hold a full page of nodes. Match the page probe's retained-read count.
const retainedReads = 16;
// Above this many pairs of equal rows, matching every pair takes noticeably long, so the edit search takes over.
const maxRowPairs = 2_000_000;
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

// Equal rows get equal numbers, which are cheap to compare.
function numberRows(before, after) {
  const numbers = new Map();
  const number = (entry) => {
    const row = JSON.stringify(entry);
    if (!numbers.has(row)) numbers.set(row, numbers.size);
    return numbers.get(row);
  };
  return [before.map(number), after.map(number)];
}

// Each row's before positions, last first, so that one after row cannot match twice in an increasing sequence.
function rowPositions(numbers) {
  const positions = new Map();
  for (let index = numbers.length - 1; index >= 0; index--) {
    const matches = positions.get(numbers[index]) ?? [];
    matches.push(index);
    positions.set(numbers[index], matches);
  }
  return positions;
}

// The longest increasing run through every pair of equal rows. It stays fast while few rows look alike, however far
// rows moved. Pairing look-alike rows by occurrence instead would report unchanged rows as changes.
function pairedMatches(positions, after) {
  const tails = [];
  for (const [at, number] of after.entries()) {
    for (const from of positions.get(number) ?? []) {
      const rank = matchRank(tails, from);
      tails[rank] = { at, from, previous: tails[rank - 1] };
    }
  }
  const matches = [];
  for (let match = tails.at(-1); match; match = match.previous) matches.push(match);
  return matches.reverse();
}

// Where this position extends an increasing run.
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

// A row that only one read has cannot be unchanged, so the search leaves it out.
function sharedRows(numbers, others) {
  const known = new Set(others);
  return numbers.flatMap((number, index) => (known.has(number) ? [{ number, index }] : []));
}

// A path holds x, the before rows it has passed, and the runs of equal rows it kept. Its diagonal is x minus the
// after rows it has passed. Start from the neighbor that is further ahead, adding one inserted or deleted row.
function editStep(paths, diagonal, edits) {
  const below = paths.get(diagonal - 1);
  const above = paths.get(diagonal + 1);
  if (diagonal === -edits || (diagonal !== edits && below.x < above.x)) return above;
  return { x: below.x + 1, kept: below.kept };
}

function followEqualRows({ x, kept }, diagonal, { before, after }) {
  let end = x;
  while (end < before.length && before[end].number === after[end - diagonal]?.number) end++;
  return { x: end, kept: end > x ? { start: x, end, diagonal, previous: kept } : kept };
}

// Myers' shortest edit search finds the same longest run. Its time grows with the number of rows times the number of
// changes, however alike the rows are, where pairing every equal row would be quadratic in a long list.
function keptRuns(rows) {
  const paths = new Map([[1, { x: 0 }]]);
  for (let edits = 0; ; edits++) {
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      const path = followEqualRows(editStep(paths, diagonal, edits), diagonal, rows);
      if (path.x >= rows.before.length && path.x - diagonal >= rows.after.length) return path.kept;
      paths.set(diagonal, path);
    }
  }
}

function searchedMatches(first, second) {
  const rows = { before: sharedRows(first, second), after: sharedRows(second, first) };
  const matches = [];
  for (let run = keptRuns(rows); run; run = run.previous) {
    for (let x = run.end - 1; x >= run.start; x--) {
      matches.push({ from: rows.before[x].index, at: rows.after[x - run.diagonal].index });
    }
  }
  return matches.reverse();
}

function orderedMatches(before, after, pairLimit) {
  const [first, second] = numberRows(before, after);
  const positions = rowPositions(first);
  const pairs = second.reduce((total, number) => total + (positions.get(number)?.length ?? 0), 0);
  return pairs > pairLimit ? searchedMatches(first, second) : pairedMatches(positions, second);
}

function spliceTree(changes, { index, deleteCount, nodes }) {
  if (deleteCount || nodes.length) changes.push({ index, deleteCount, nodes });
}

export function diffTree(before, after, { pairLimit = maxRowPairs } = {}) {
  const changes = [];
  let from = 0;
  let index = 0;
  for (const { at, from: match } of orderedMatches(before, after, pairLimit)) {
    spliceTree(changes, { index, deleteCount: match - from, nodes: after.slice(index, at) });
    from = match + 1;
    index = at + 1;
  }
  spliceTree(changes, { index, deleteCount: before.length - from, nodes: after.slice(index) });
  return changes;
}
