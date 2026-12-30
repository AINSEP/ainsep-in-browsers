const flags = ['checked', 'disabled', 'expanded', 'focused', 'pressed', 'readonly', 'required', 'selected'];

function stateValue(value) {
  if (value === 'true' || value === 'false') return value === 'true';
  if (typeof value === 'boolean' || value === 'mixed') return value;
}

function publicState(properties) {
  const state = {};
  let level;
  for (const { name, value: property } of properties) {
    if (name === 'level' && typeof property.value === 'number') level = property.value;
    if (!flags.includes(name)) continue;
    const value = stateValue(property.value);
    if (value !== undefined) state[name] = value;
  }
  return { state: Object.keys(state).length ? state : undefined, level };
}

function readNode({ role, name, value, properties = [] }) {
  return {
    role: role?.value ?? 'none',
    name: name?.value,
    value: value?.value,
    ...publicState(properties),
  };
}

export function accessibilityEntries(nodes, anchors) {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const pending = [{ id: nodes[0].nodeId, depth: 0 }];
  const entries = [];
  while (pending.length) {
    const { id, depth } = pending.pop();
    const node = byId.get(id);
    if (!byId.delete(id)) continue;
    const { childIds = [], backendDOMNodeId, ignored } = node;
    entries.push({ depth, ignored, index: anchors.get(backendDOMNodeId), node: readNode(node) });
    for (const child of childIds.toReversed()) pending.push({ id: child, depth: depth + 1 });
  }
  return entries;
}
