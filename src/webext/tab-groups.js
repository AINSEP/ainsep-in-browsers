const activeStyle = { title: 'AINSEP', color: 'yellow' };

function hasAgentTitle(title = '') {
  // Older builds appended the client name with either separator. A bare prefix would match user titles.
  return title === activeStyle.title || title.startsWith('AINSEP ·') || title.startsWith('AINSEP -');
}

async function ungroupOrphan(api, groupId) {
  const tabs = await api.tabs.query({ groupId });
  if (!tabs.length) return;
  // The group may have been renamed since the startup scan. Respect its current title.
  const { title } = await api.tabGroups.get(groupId);
  if (hasAgentTitle(title)) await api.tabs.ungroup(tabs.map(({ id }) => id));
}

export function createAgentGroups(api) {
  const groups = new Map();
  const activeTabs = new Map();
  let pending = Promise.resolve();
  // Older Firefox builds expose neither tab groups nor the operation that removes them.
  const supported = () => api.tabs.group && api.tabs.ungroup && api.tabGroups;

  function enqueue(run, fallback) {
    if (!supported()) return Promise.resolve(fallback);
    // The strip is shared across clients. Serialize lookups and writes so show and hide can't overtake each other.
    const next = pending.then(run).catch(() => fallback);
    pending = next;
    return next;
  }

  async function show({ id }, owner) {
    const tab = await api.tabs.get(id);
    if (tab.pinned) return false;
    const existing = groups.get(tab.groupId);
    // A tab already in a user-created group stays there.
    if (tab.groupId >= 0 && !existing?.members.has(id)) return false;
    if (existing && existing.owner !== owner) return false;
    const group = existing ?? (await assignGroup(api.tabs, groups, { tab, owner }));
    const first = !group.active.size;
    group.active.add(id);
    activeTabs.set(id, group);
    if (first) await api.tabGroups.update(group.id, activeStyle);
    return true;
  }

  async function hide(id) {
    const group = activeTabs.get(id);
    if (!group) return;
    activeTabs.delete(id);
    group.active.delete(id);
    if (group.active.size) return;
    await clearGroup(api, groups, group);
  }

  async function clearOrphans() {
    // Browser groups outlive a background instance, but its in-flight agent actions do not.
    if (!api.tabGroups.query) return;
    for (const { id, title } of await api.tabGroups.query({})) {
      if (groups.has(id) || !hasAgentTitle(title)) continue;
      // A window or group may close during the sweep. Continue with the other groups.
      await ungroupOrphan(api, id).catch(() => {});
    }
  }

  return {
    clearOrphanedTabGroups: () => enqueue(clearOrphans, undefined),
    groupTab: (tab, owner) => enqueue(() => show(tab, owner), false),
    ungroupTab: (id) => enqueue(() => hide(id), undefined),
  };
}

async function assignGroup(tabs, groups, { tab, owner }) {
  const previous = adjacentGroup(await tabs.query({ windowId: tab.windowId }), groups, { tab, owner });
  const options = previous ? { groupId: previous.id } : { createProperties: { windowId: tab.windowId } };
  const id = await tabs.group({ tabIds: [tab.id], ...options });
  const group = previous ?? { id, owner, members: new Set(), active: new Set() };
  group.members.add(tab.id);
  groups.set(id, group);
  return group;
}

function adjacentGroup(tabs, groups, { tab, owner }) {
  // Adding at the end of a contiguous group lets even a user-shared tab keep its strip index.
  const neighbor = tabs.find(({ index }) => index === tab.index - 1);
  const group = groups.get(neighbor?.groupId);
  if (!group || group.owner !== owner || !group.members.has(neighbor.id)) return undefined;
  return tabs.some(({ groupId, index }) => groupId === group.id && index > tab.index) ? undefined : group;
}

async function clearGroup(api, groups, group) {
  try {
    const members = await api.tabs.query({ groupId: group.id });
    if (members.some(({ id }) => !group.members.has(id))) {
      // A user added tabs to this group. Ungrouping just ours can reorder the strip, so only clear the branding.
      await api.tabGroups.update(group.id, { title: '', color: 'grey' });
    } else if (members.length) {
      await api.tabs.ungroup(members.map(({ id }) => id));
    }
  } finally {
    groups.delete(group.id);
  }
}
