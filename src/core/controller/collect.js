const defaultCollectMs = 20_000;
// Each still round waits a second at the end of the list, and a slow feed can need a few of them.
const stillRounds = 3;
// The reply carries a result twice, so keep both copies of the records well inside the message limit.
const replyBytes = 48_000;
const encoder = new TextEncoder();

/**
 * Reads a list to its end, one scroll step at a time.
 * @param {{ run: (operation: object) => Promise<any>, now: () => number, check: () => Promise<any>, signal?: AbortSignal }} page
 */
export async function collectRecords({ run, now, check, signal }, { fields: [field], timeoutMs = defaultCollectMs }) {
  const deadline = now() + timeoutMs;
  const step = async () => {
    signal?.throwIfAborted();
    await check();
    return run({ kind: 'collect-step', field });
  };
  await run({ kind: 'collect-start', field });
  let read;
  try {
    read = await readToEnd(step, () => now() >= deadline);
  } catch (error) {
    // Give the page its scroll position back. The first error says more than one from a page that is gone.
    await run({ kind: 'collect-stop' }).catch(() => {});
    throw error;
  }
  const { records, stopped } = read;
  const { omissions } = await run({ kind: 'collect-stop' });
  const cut = omissions.some(({ reason }) => reason === 'scan-limit');
  return {
    fields: { [field.name]: records },
    omitted: cut ? [field.name] : [],
    omissions: { [field.name]: omissions },
    scroll: { collected: records.length, stopped },
  };
}

async function readToEnd(step, expired) {
  const records = [];
  let still = 0;
  let hidden = false;
  while (still < stillRounds) {
    const part = await step();
    records.push(...part.records);
    hidden ||= part.hidden;
    still = part.more || part.moved || part.records.length ? 0 : still + 1;
    if (still < stillRounds && expired()) return { records, stopped: 'time' };
  }
  // A page in a background tab may not load more rows, so its end can be a false one.
  return { records, stopped: hidden ? 'background' : 'end' };
}

/** Fits a collected list into one reply. The saved file keeps all of it. */
export function replyPart(extraction) {
  const [[name, records]] = Object.entries(extraction.fields);
  const shown = fittingCount(records);
  const left = records.length - shown;
  if (!left) return extraction;
  return {
    ...extraction,
    fields: { [name]: records.slice(0, shown) },
    omitted: [name],
    omissions: { [name]: [...shownOmissions(extraction.omissions[name], shown), { reason: 'limit', count: left }] },
  };
}

function fittingCount(records) {
  let bytes = 0;
  const end = records.findIndex((record) => {
    bytes += encoder.encode(JSON.stringify(record)).length + 1;
    return bytes > replyBytes;
  });
  return end === -1 ? records.length : end;
}

// Positions of records outside this reply would only confuse, and a long list can have thousands of them.
function shownOmissions(omissions, shown) {
  return omissions
    .map((entry) => (entry.records ? { ...entry, records: entry.records.filter((index) => index < shown) } : entry))
    .filter(({ records }) => !records || records.length);
}
