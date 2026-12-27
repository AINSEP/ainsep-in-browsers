/**
 * @typedef {{tag: string, block?: boolean, level?: number, start?: number, href?: string, name?: string, src?: string,
 *   text?: string, language?: string, colSpan?: number, rowSpan?: number, layout?: boolean}} ContentElement
 * @typedef {string | ContentElement | {end: string}} ContentToken
 */

// Elements that hold no other content, so no end token follows them.
const leaves = new Set(['img', 'pre', 'br', 'hr']);
const marks = new Map([
  ['strong', '**'],
  ['em', '_'],
  ['del', '~~'],
  ['code', '`'],
]);
// These continue the line around them unless the page shows them as blocks.
const inlineTags = new Set(['a', 'img', 'br', ...marks.keys()]);

/** Writes the elements that a page read reports as Markdown. */
export function renderMarkdown(/** @type {ContentToken[]} */ tokens) {
  return blocks(contentTree(tokens)).join('\n\n');
}

function contentTree(tokens) {
  const root = { tag: 'root', children: [] };
  const open = [root];
  for (const token of tokens) {
    const parent = open.at(-1);
    if (typeof token === 'string') parent.children.push(token);
    else if (token.end) closeElement(open);
    else {
      const node = { ...token, block: token.block || !inlineTags.has(token.tag), children: [] };
      parent.children.push(node);
      if (!leaves.has(node.tag)) open.push(node);
    }
  }
  return root.children;
}

function closeElement(open) {
  const node = open.pop();
  const parent = open.at(-1);
  // Emphasis around whole paragraphs is a wrapper. A link stays one link, whatever it holds.
  if (marks.has(node.tag)) node.block ||= node.children.some(({ block }) => block);
  if (node.tag === 'table' || node.tables) parent.tables = true;
}

function blocks(nodes) {
  const written = [];
  let line = [];
  const endLine = () => {
    written.push(tidy(inline(line)));
    line = [];
  };
  for (const node of nodes) {
    if (!node.block) {
      line.push(node);
      continue;
    }
    endLine();
    written.push(...block(node));
  }
  endLine();
  return written.filter(Boolean);
}

/** @type {Record<string, (node: any) => string[]>} */
const blockWriters = {
  a: (node) => [tidy(inlineNode(node))],
  img: (node) => [inlineNode(node)],
  br: () => [],
  hr: () => ['---'],
  heading,
  blockquote: ({ children }) => [prefixLines(blocks(children).join('\n\n'), '> ')],
  pre: codeBlock,
  ul: list,
  ol: list,
  table,
};

function block(node) {
  const write = blockWriters[node.tag];
  if (write) return write(node);
  // Emphasis that holds no blocks is a line of its own.
  if (marks.has(node.tag) && !node.children.some(({ block }) => block)) return [tidy(inlineNode(node))];
  return blocks(node.children);
}

function heading({ level, children }) {
  const text = oneLine(inline(children));
  return text ? [`${'#'.repeat(level)} ${text}`] : [];
}

function codeBlock({ text, language = '' }) {
  if (!text.trim()) return [];
  const fence = fenceFor(text, 3); // A code block starts with at least three backticks.
  const separator = text.endsWith('\n') ? '' : '\n';
  return [`${fence}${language}\n${text}${separator}${fence}`];
}

// Code can hold backticks itself, so its fence is longer than any run inside it.
function fenceFor(text, shortest) {
  const runs = text.match(/`+/g) ?? [];
  return '`'.repeat(Math.max(shortest, ...runs.map(({ length }) => length + 1)));
}

function list({ tag, start = 1, children }) {
  let number = start;
  const items = [];
  for (const child of children) {
    const text = blocks([child]).join('\n');
    if (!text) continue;
    const marker = tag === 'ol' ? `${number}. ` : '- ';
    const indent = ' '.repeat(marker.length);
    // Some pages nest a list directly in a list, without an item around it.
    const item = child.tag === 'li';
    if (item) number++;
    items.push((item ? marker : indent) + text.replaceAll('\n', `\n${indent}`));
  }
  return [items.join('\n')];
}

function table({ layout, tables, children }) {
  const rows = children.filter(({ tag }) => tag === 'row');
  const grid = tableGrid(rows);
  const columns = Math.max(0, ...grid.map(({ length }) => length));
  // Pages also use tables to arrange content, which reads better as plain blocks.
  if (layout || tables || columns < 2) return blocks(children);
  const lines = grid.map((cells) => tableRow(Array.from({ length: columns }, (_, column) => cells[column] ?? '')));
  // A Markdown table needs a heading row, so a table without one gets an empty row.
  if (!headingRow(rows[0])) lines.unshift(tableRow(Array(columns).fill('')));
  lines.splice(1, 0, tableRow(Array(columns).fill('---')));
  return [...blocks(children.filter(({ tag }) => tag !== 'row')), lines.join('\n')];
}

const isCell = ({ tag }) => tag === 'cell' || tag === 'heading-cell';

function headingRow({ children }) {
  return children.filter(isCell).every(({ tag }) => tag === 'heading-cell');
}

const tableRow = (cells) => `| ${cells.join(' | ')} |`;

// Puts each cell in its column. A cell that spans rows or columns leaves the other places empty.
function tableGrid(rows) {
  /** @type {number[]} The rows below that a cell above still covers, for each column. */
  const covered = [];
  return rows.map(({ children }) => {
    const cells = [];
    const passCovered = () => {
      while (covered[cells.length] > 0) {
        covered[cells.length]--;
        cells.push('');
      }
    };
    for (const cell of children.filter(isCell)) {
      passCovered();
      const text = oneLine(inline(cell.children)).replaceAll('|', '\\|');
      for (let column = 0; column < (cell.colSpan ?? 1); column++) {
        covered[cells.length] = (cell.rowSpan ?? 1) - 1;
        cells.push(column ? '' : text);
      }
    }
    passCovered();
    return cells;
  });
}

function inline(nodes) {
  return nodes.map(inlineNode).join('');
}

function inlineNode(node) {
  if (typeof node === 'string') return node;
  const { tag, children } = node;
  if (tag === 'br') return '\n';
  if (tag === 'img') return `![${oneLine(node.name)}](${linkTarget(node.src)})`;
  if (tag === 'pre') return ` ${codeSpan(oneLine(node.text))} `;
  const text = inline(children);
  if (tag === 'a') return around(text || node.name, (label) => `[${label}](${linkTarget(node.href)})`);
  if (tag === 'code') return around(text, codeSpan);
  const mark = marks.get(tag);
  if (mark) return around(text, (words) => mark + words + mark);
  // Blocks inside a link or a table cell share its line.
  return ` ${text} `;
}

function codeSpan(text) {
  const fence = fenceFor(text, 1);
  return fence + text + fence;
}

// Marks have to touch the words they belong to, so spaces move outside.
function around(text, write) {
  const words = oneLine(text);
  if (!words) return text && ' ';
  return `${/^\s/.test(text) ? ' ' : ''}${write(words)}${/\s$/.test(text) ? ' ' : ''}`;
}

// A bracket would end the link early.
const linkTarget = (url) => url.replaceAll('(', '%28').replaceAll(')', '%29');

function oneLine(text) {
  return text.replace(/\s+/g, ' ').trim(); // Line breaks count as spaces here.
}

function tidy(text) {
  return text.split('\n').map(oneLine).join('\n').trim();
}

function prefixLines(text, prefix) {
  return text && prefix + text.replaceAll('\n', `\n${prefix}`);
}
