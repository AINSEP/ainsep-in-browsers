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

function projectNode({ index, ignored, node }, facts, { parent, filter, depth }) {
  const shown = !ignored && (filter !== 'interactive' || facts.actionable === true);
  const hidden = parent.hidden || parent.depth >= depth;
  const scope = { depth: parent.depth + Number(shown), hidden: hidden || facts.manual };
  if (hidden || !shown) return { scope };
  return { scope, entry: { index, depth: parent.depth, ...publicEntry(node, facts) } };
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
