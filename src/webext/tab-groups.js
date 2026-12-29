const recordKey = 'ainsep-agent-tab-groups';
// Session storage empties on a browser restart or extension reload, so a missing marker shows that one happened.
const sessionKey = 'ainsep-agent-tab-groups-session';
const activityColor = 'yellow';

export function createAgentGroups(api) {
  const context = {
    api,
    groups: new Map(),
    activeTabs: new Map(),
    // Browser groups outlive a restart, so their records must too.
    storage: api.storage?.local,
    session: api.storage?.session,
  };
  let pending = Promise.resolve();
  // Older Firefox builds do not support the full set of tab group operations.
  const supported = () => api.tabs.group && api.tabs.ungroup && api.tabGroups?.get && api.tabGroups?.update;

  function enqueue(run, fallback) {
    if (!supported()) return Promise.resolve(fallback);
    // The strip is shared across clients. Keep lookups and writes in order with the associated storage updates.
    const next = pending.then(run).catch(() => fallback);
    pending = next;
    return next;
  }

  return {
    clearOrphanedTabGroups: () => enqueue(() => clearOrphans(context), undefined),
    groupTab: (tab, owner, title = 'AINSEP') => enqueue(() => show(context, tab, { owner, title }), false),
    // A restart sweep knows member tabs only by address, so records follow each navigation.
    followTabAddress: (id) => {
      const member = [...context.groups.values()].some(({ members }) => members.has(id));
      return member ? enqueue(() => saveLiveRecords(context)) : Promise.resolve();
    },
    ungroupTab: (id) => enqueue(() => hide(context, id), undefined),
    renameAgentGroups: (owner, title) =>
      enqueue(() => renameGroups(context, { owner, title }), {
        groupingAvailable: Boolean(supported()),
        updatedGroups: 0,
      }),
  };
}

async function show(context, { id }, { owner, title }) {
  const { api, groups, activeTabs } = context;
  const tab = await api.tabs.get(id);
  if (tab.pinned) return false;
  const existing = groups.get(tab.groupId);
  // A tab already in someone else's group stays there.
  if (tab.groupId >= 0 && !(existing?.owner === owner && existing.members.has(id))) return false;
  if (existing && !(await stillOwned(api, existing))) return false;
  const group = existing ?? (await assignGroup(context, tab, { owner, title }));
  group.active.add(id);
  activeTabs.set(id, group);
  return true;
}

async function assignGroup(context, tab, { owner, title }) {
  const { api } = context;
  const adjacent = adjacentGroup(await api.tabs.query({ windowId: tab.windowId }), context.groups, { tab, owner });
  const previous = adjacent && (await stillOwned(api, adjacent)) ? adjacent : undefined;
  const options = previous ? { groupId: previous.id } : { createProperties: { windowId: tab.windowId } };
  const id = await api.tabs.group({ tabIds: [tab.id], ...options });
  const group = previous ?? {
    id,
    owner,
    title,
    windowId: tab.windowId,
    color: activityColor,
    members: new Set(),
    active: new Set(),
  };
  group.members.add(tab.id);
  if (!previous) await styleGroup(api, group);
  context.groups.set(id, group);
  await saveLiveRecords(context);
  return group;
}

async function styleGroup(api, group) {
  try {
    await api.tabGroups.update(group.id, { title: group.title, color: activityColor });
  } catch (error) {
    // An unsuccessful style write must not leave an anonymous group behind.
    await clearGroup(api, { ...group, title: undefined }, { relinquish: false }).catch(() => {});
    throw error;
  }
}

function adjacentGroup(tabs, groups, { tab, owner }) {
  // Adding at the end of a contiguous group lets even a user-shared tab keep its strip index.
  const neighbor = tabs.find(({ index }) => index === tab.index - 1);
  const group = groups.get(neighbor?.groupId);
  if (!group || group.owner !== owner || !group.members.has(neighbor.id)) return undefined;
  return tabs.some(({ groupId, index }) => groupId === group.id && index > tab.index) ? undefined : group;
}

async function hide(context, id) {
  const { activeTabs, groups, api } = context;
  const group = activeTabs.get(id);
  if (!group) return;
  activeTabs.delete(id);
  group.active.delete(id);
  if (group.active.size) return;
  try {
    await clearGroup(api, group);
  } finally {
    groups.delete(group.id);
    await saveLiveRecords(context);
  }
}

async function groupMembers(api, group) {
  const tabs = await api.tabs.query({ groupId: group.id });
  if (!tabs.length) return tabs;
  const { title } = await api.tabGroups.get(group.id);
  if ((title ?? '') !== (group.title ?? '') || tabs.some(({ windowId }) => windowId !== group.windowId)) return [];
  return tabs;
}

function foreignMembers(group, members) {
  return members.some(({ id }) => !group.members.has(id));
}

async function stillOwned(api, group) {
  const members = await groupMembers(api, group);
  return members.length > 0 && !foreignMembers(group, members);
}

async function clearGroup(api, group, { relinquish = true } = {}) {
  const members = await groupMembers(api, group);
  if (!members.length) return;
  if (foreignMembers(group, members)) {
    // A user added tabs to this group. Ungrouping just ours can reorder the strip.
    if (relinquish) await api.tabGroups.update(group.id, { title: '', color: 'grey' });
    return;
  }
  await api.tabs.ungroup(members.map(({ id }) => id));
}

async function renameGroups(context, { owner, title }) {
  const { api, groups } = context;
  const matching = [...groups.values()].filter((group) => group.owner === owner);
  const results = await Promise.allSettled(matching.map((group) => renameGroup(api, group, title)));
  await saveLiveRecords(context);
  return {
    groupingAvailable: true,
    updatedGroups: results.filter((entry) => entry.status === 'fulfilled' && entry.value).length,
  };
}

async function renameGroup(api, group, title) {
  if (group.title === title || !(await stillOwned(api, group))) return false;
  await api.tabGroups.update(group.id, { title });
  group.title = title;
  return true;
}

async function memberUrl(api, id) {
  try {
    const { url, incognito } = await api.tabs.get(id);
    // Private addresses are never written to disk; private groups do not outlive the browser anyway.
    return incognito ? null : (url ?? null);
  } catch {
    return undefined;
  }
}

async function liveRecord(api, { id, members, title, windowId, color }) {
  const addresses = await Promise.all([...members].map(async (member) => [member, await memberUrl(api, member)]));
  const urls = [];
  for (const [member, url] of addresses) {
    // Idle tabs can stay grouped, but tabs that closed no longer belong in the restart record.
    if (url === undefined) members.delete(member);
    else urls.push(url);
  }
  return { id, members: [...members], title, windowId, color, urls };
}

async function saveLiveRecords({ api, storage, groups }) {
  if (!storage) return;
  const records = await Promise.all([...groups.values()].map((group) => liveRecord(api, group)));
  // Grouping still works for the current background lifetime if local storage is unavailable.
  await storage.set({ [recordKey]: records }).catch(() => {});
}

// A browser restart gives restored groups and tabs new ids, leaving title, color and tab addresses to go by.
function looksRecorded(group, records) {
  return records.some(({ title, color }) => group.title === title && group.color === color);
}

// Every tab must take its own recorded address, so a tab that someone else added keeps the group.
function holdsOnly(tabs, { urls = [] }) {
  const unclaimed = [...urls];
  return tabs.every((tab) => {
    const at = unclaimed.indexOf(tab.url || tab.pendingUrl);
    if (at < 0) return false;
    unclaimed.splice(at, 1);
    return true;
  });
}

async function ungroupRestored(api, { id }, records) {
  const tabs = await api.tabs.query({ groupId: id });
  if (!tabs.length) return;
  // The user may have renamed the group since it was listed.
  const group = await api.tabGroups.get(id);
  const ours = records.filter((record) => looksRecorded(group, [record]));
  if (!ours.some((record) => holdsOnly(tabs, record))) return;
  await api.tabs.ungroup(tabs.map((tab) => tab.id));
}

async function sweepRestored({ api, groups }, records) {
  const styled = records.filter(({ color }) => color);
  if (!styled.length) return;
  for (const group of await api.tabGroups.query({})) {
    // A group that kept a recorded id is judged by its members instead.
    const known = groups.has(group.id) || records.some(({ id }) => id === group.id);
    // A group that closed meanwhile cannot keep later leftover groups from being checked.
    if (!known && looksRecorded(group, styled)) await ungroupRestored(api, group, styled).catch(() => {});
  }
}

async function clearOrphans(context) {
  const { api, storage, session, groups } = context;
  if (!storage) return;
  const { [recordKey]: records = [] } = await storage.get(recordKey);
  // Without session storage a restart cannot be told apart, so only ids and titles are trusted.
  const restarted = Boolean(session) && !(await session.get(sessionKey))[sessionKey];
  for (const record of records) {
    if (groups.has(record.id)) continue;
    // A missing group or a user edit cannot keep later recorded groups from being checked.
    await clearGroup(api, { ...record, members: new Set(record.members) }, { relinquish: false }).catch(() => {});
  }
  if (restarted) {
    await sweepRestored(context, records);
    await session.set({ [sessionKey]: true });
  }
  await saveLiveRecords(context);
}
