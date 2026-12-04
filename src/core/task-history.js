const storageKey = 'ainsepTaskHistory';
const terminalOutcomes = new Set(['completed', 'failed', 'stopped']);

function ownedRun(items, { id, owner }) {
  const index = items.findIndex((item) => item.id === id && item.owner === owner && item.outcome === 'running');
  if (index < 0) throw new Error('This sidebar task is no longer running.');
  return index;
}

function historyEntry(record, active) {
  const item = { ...record };
  delete item.owner;
  if (item.outcome === 'running' && !active.has(item.id)) item.outcome = 'interrupted';
  return item;
}

async function begin({ active, edit, newId, now }, { owner, prompt }) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Enter a task prompt.');
  const id = newId();
  active.set(id, owner);
  try {
    await edit((records) =>
      records.unshift({ id, owner, prompt, startedAt: now(), tabs: [], steps: [], outcome: 'running' }),
    );
  } catch (error) {
    active.delete(id);
    throw error;
  }
  return id;
}

export function createTaskHistory(storage, { newId, now = Date.now, onChange }) {
  const active = new Map();
  let queue = Promise.resolve();
  const readStored = async () => (await storage.get(storageKey))[storageKey] ?? [];

  function edit(update) {
    // Serialize read-modify-write so concurrent panels cannot overwrite one another's records.
    const write = queue.then(async () => {
      const records = await readStored();
      const changed = update(records);
      await storage.set({ [storageKey]: records });
      onChange();
      return changed;
    });
    queue = write.catch(() => {});
    return write;
  }

  return {
    begin: (input) => begin({ active, edit, newId, now }, input),
    step({ id, owner, step }) {
      if (active.get(id) !== owner) return;
      return edit((records) => {
        const record = records[ownedRun(records, { id, owner })];
        record.steps.push(step);
        if (step.tabId && !record.tabs.includes(step.tabId)) record.tabs.push(step.tabId);
      });
    },
    async finish({ id, owner, outcome }) {
      if (!terminalOutcomes.has(outcome)) throw new Error('Invalid task outcome.');
      await edit((records) => {
        const index = ownedRun(records, { id, owner });
        records[index] = { ...records[index], outcome, finishedAt: now() };
      });
      active.delete(id);
    },
    disconnect(owner) {
      for (const [id, panel] of active) {
        if (panel === owner) active.delete(id);
      }
    },
    async list() {
      await queue;
      return (await readStored()).map((item) => historyEntry(item, active));
    },
  };
}
