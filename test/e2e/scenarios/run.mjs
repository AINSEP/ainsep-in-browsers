import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scenarios } from './cases/index.mjs';
import { unpackPortable } from './package.mjs';
import { report } from './report.mjs';
import { createRuntime } from './runtime.mjs';
import { startSession } from './session.mjs';

const browserNames = ['chrome', 'firefox'];
const usage =
  'Usage: node test/e2e/scenarios/run.mjs <portable.zip> --browser chrome|firefox [--dpr 1,2] [--only id,id] [--out <dir>]';
// The overall deadline includes browser and companion startup. Cleanup has its own deadlines.
const scenarioTimeout = 120_000;

function selection({ only, browser, dpr }) {
  const requested = only === undefined ? scenarios.map(({ id }) => id) : only.split(',');
  for (const id of requested) {
    if (!scenarios.some((scenario) => scenario.id === id)) throw new Error(`Unknown scenario ID: "${id}".`);
  }
  const ratios = dpr.split(',');
  if (ratios.some((ratio) => ratio !== '1' && ratio !== '2')) throw new Error('Choose DPR 1, 2, or 1,2.');
  const variants = scenarios
    .filter((scenario) => requested.includes(scenario.id) && scenario.browsers.includes(browser))
    .flatMap((scenario) =>
      scenario.dpr.filter((ratio) => ratios.includes(String(ratio))).map((dpr) => ({ scenario, browser, dpr })),
    );
  if (!variants.length) throw new Error('No scenarios match the browser, DPR, and scenario IDs.');
  return variants;
}

function options() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      browser: { type: 'string' },
      dpr: { type: 'string', default: '1,2' },
      only: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (positionals.length !== 1 || !browserNames.includes(values.browser)) throw new Error(usage);
  const [archive] = positionals;
  const directory = resolve(values.out ?? join('dist', 'scenarios', values.browser));
  return { archive: resolve(archive), directory, variants: selection(values), partial: values.only !== undefined };
}

function diagnostics() {
  let output = '';
  return {
    remember: (chunk) => {
      // Bound in-memory stderr even when a process emits large lines.
      output = (output + chunk).slice(-128_000);
    },
    tail: async (scratch) => {
      const native = await readFile(join(scratch, 'native.stderr'), 'utf8').catch(() => '');
      const peer = await readFile(join(scratch, 'peer', 'native.stderr'), 'utf8').catch(() => '');
      // Keep some browser output even when the native host is noisy.
      const nativeLines = (native + '\n' + peer).trimEnd().split('\n').filter(Boolean).slice(-100);
      const browserLines = output
        .trimEnd()
        .split('\n')
        .slice(-(200 - nativeLines.length));
      return ['Browser and MCP output', ...browserLines, 'Native companion stderr', ...nativeLines].join('\n');
    },
  };
}

async function runVariant({ scenario, browser, dpr }, packageFiles) {
  const result = { id: scenario.id, title: scenario.title, browser, dpr, status: 'pass', durationMs: 0, notes: [] };
  const tools = packageFiles.platformTools(browser);
  if (scenario.requiredTool && !tools.some(({ name }) => name === scenario.requiredTool)) {
    result.status = 'skip';
    result.reason = `The packaged ${browser} capability profile excludes ${scenario.requiredTool}.`;
    return { result };
  }
  const started = performance.now();
  const lifecycle = new AbortController();
  const deadline = AbortSignal.timeout(scenarioTimeout);
  const logs = diagnostics();
  const runtime = createRuntime(AbortSignal.any([lifecycle.signal, deadline]), logs.remember);
  let scratch;
  let log;
  let inventory;
  const evidence = new Set();
  const errors = [];
  try {
    // A short absolute path leaves enough room for the named Unix-domain socket on macOS.
    scratch = await realpath(await mkdtemp('/tmp/ainsep-scenario-'));
    const note = (message) => result.notes.push(message);
    const session = await startSession({ browser, dpr, packageFiles, runtime, scratch, note, scenario });
    inventory = { browser, tools: session.mcp.tools.map(({ name }) => name) };
    session.mcp.evidence = evidence;
    await scenario.run({ ...session, scratch });
    runtime.signal.throwIfAborted();
  } catch (error) {
    errors.push(
      deadline.aborted ? `Scenario exceeded ${scenarioTimeout / 1000} seconds. ${error.message}` : error.message,
    );
  } finally {
    lifecycle.abort(new Error('The scenario session ended.'));
    const cleanup = await runtime.close();
    errors.push(...cleanup.map((message) => `Cleanup: ${message}`));
    if (scratch && errors.length) log = await logs.tail(scratch);
    if (scratch) {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
        errors.push(`Cleanup: ${error.message}`);
      });
    }
  }
  if (errors.length) {
    result.status = 'fail';
    result.error = errors.join('\n');
  } else {
    result.evidence = [...evidence].sort();
  }
  result.durationMs = Math.round(performance.now() - started);
  return { result, log: log ?? '', inventory };
}

async function main() {
  const { archive, directory, variants, partial } = options();
  const inventoryFile = join(directory, 'inventory.json');
  await rm(inventoryFile, { force: true });
  const extracted = await realpath(await mkdtemp('/tmp/ainsep-portable-'));
  try {
    const packageFiles = await unpackPortable(archive, extracted);
    const outcomes = [];
    for (const variant of variants) {
      const outcome = await runVariant(variant, packageFiles);
      const { status, id, browser, dpr, durationMs, error, reason } = outcome.result;
      console.log(`${status.toUpperCase()} ${id} (${browser}, DPR ${dpr}, ${durationMs} ms)`);
      if (error || reason) console.log(error ?? reason);
      outcomes.push(outcome);
    }
    await report(directory, outcomes);
    if (!partial) {
      // Inventory comes from the session's tools/list reply, before scenario code can call any tool.
      const inventory = outcomes.find((outcome) => outcome.inventory)?.inventory;
      if (!inventory) throw new Error('No isolated session produced an MCP tool inventory.');
      await writeFile(inventoryFile, JSON.stringify(inventory, null, 2) + '\n');
    }
    if (outcomes.some(({ result }) => result.status === 'fail')) process.exitCode = 1;
  } finally {
    await rm(extracted, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
