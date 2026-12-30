// Chrome's rows for runs of text. InlineTextBox and LineBreak have no readable DOM text, so their names are removed.
const textRoles = new Set(['StaticText', 'InlineTextBox', 'LineBreak']);
// The DOM reader also lifts the children of these wrappers when they have no name.
const wrapperRoles = new Set(['generic', 'none', 'presentation', 'region', 'rowgroup']);

function queryRoot(entries, index) {
  if (index === undefined) return 0;
  const start = entries.findIndex((entry) => entry.index === index);
  if (start < 0) throw new Error('This element has no browser-engine accessibility node. Read it with source dom.');
  return start;
}

// Each source entry is in document order with its engine depth, including ignored nodes that organize descendants.
export function projectEngineTree(entries, facts, { index, filter, depth = Infinity }) {
  const start = queryRoot(entries, index);
  const base = entries[start].depth;
  const ancestors = [];
  const output = [];
  for (let i = start; i < entries.length; i++) {
    const entry = entries[i];
    const level = entry.depth - base;
    if (level <= 0 && i !== start) break;
    ancestors.length = level;
    const parent = ancestors.at(-1) ?? { depth: 0, hidden: false };
    const item = projectNode(entry, facts[i], { parent, filter, depth });
    ancestors.push(item.scope);
    if (item.entry) output.push(item.entry);
  }
  return output;
}

// A row with only a role says nothing, and text that equals its parent's name is already in the reply.
// A reference, state, value, link, level or masked mark always keeps a row.
function redundant({ actionable, node }, parentName) {
  const { role, name, ...details } = node;
  if (actionable || Object.keys(details).length) return false;
  if (textRoles.has(role)) return !name || name === parentName;
  return !name && wrapperRoles.has(role);
}

function projectNode({ index, ignored, node }, facts, { parent, filter, depth }) {
  const listed = !ignored && (filter !== 'interactive' || facts.actionable === true);
  const item = listed ? publicEntry(node, facts) : undefined;
  // A left-out row adds no depth, so its children take its place under the parent.
  const shown = item !== undefined && !redundant(item, parent.name);
  const hidden = parent.hidden || parent.depth >= depth;
  const scope = {
    depth: parent.depth + Number(shown),
    hidden: hidden || facts.manual,
    name: shown ? contentName(item.node) : parent.name,
  };
  if (hidden || !shown) return { scope };
  return { scope, entry: { index, depth: parent.depth, ...item } };
}

// The root is named by the document title, which is not page content. Text that matches it stays.
function contentName({ role, name }) {
  return role === 'RootWebArea' ? undefined : name;
}

function publicEntry({ role, state, level }, { name, value, href, manual, actionable }) {
  if (manual) return { actionable, node: { role, name: name || 'Sensitive field', manual: true } };
  return {
    actionable,
    node: {
      role,
      ...(name && { name }),
      ...(value && { value }),
      ...(state && { state }),
      ...(level && { level }),
      ...(href && { href }),
    },
  };
}
