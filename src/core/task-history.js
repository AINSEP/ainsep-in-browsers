const storageKey = 'ainsepTaskHistory';
const terminalOutcomes = new Set(['completed', 'failed', 'stopped']);

function ownedRun(items, { id, owner }, outcome) {
  const index = items.findIndex(
    (item) => item.id === id && item.owner === owner && (!outcome || item.outcome === outcome),
  );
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

function applySteps(record, steps) {
  record.steps = steps;
  record.tabs = [...new Set(steps.map(({ tabId }) => tabId).filter(Boolean))];
}

async function finish({ active, edit, now }, { id, owner, outcome, result, steps }) {
  if (!terminalOutcomes.has(outcome)) throw new Error('Invalid task outcome.');
  await edit((records) => {
    const index = ownedRun(records, { id, owner });
    const previous = records[index];
    if (terminalOutcomes.has(previous.outcome)) return false;
    const record = { ...previous, outcome, finishedAt: now() };
    if (result) record.result = result;
    if (steps) applySteps(record, steps);
    records[index] = record;
    return true;
  });
  active.delete(id);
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
      if (changed !== false) {
        await storage.set({ [storageKey]: records });
        onChange();
      }
      return changed;
    });
    queue = write.catch(() => {});
    return write;
  }

  return {
    begin: (input) => begin({ active, edit, newId, now }, input),
    async restore({ id, owner }) {
      await queue;
      const records = await readStored();
      if (!records.some((item) => item.id === id && item.owner === owner && item.outcome === 'running')) return false;
      active.set(id, owner);
      return true;
    },
    progress: ({ id, owner, steps }) =>
      edit((records) => applySteps(records[ownedRun(records, { id, owner }, 'running')], steps)),
    finish: (input) => finish({ active, edit, now }, input),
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
