import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import coverage from 'istanbul-lib-coverage';
import instrument from 'istanbul-lib-instrument';
import report from 'istanbul-lib-report';
import reporters from 'istanbul-reports';
import v8toIstanbul from 'v8-to-istanbul';
import { releaseSources, runtimeFiles } from './inventory.mjs';
import {
  combinedPerFilePercentages,
  measuredPercentages,
  parseBaseline,
  partitionTestCoverage,
  perFileCoverageLine,
  perFileFailures,
  raisedBaseline,
  ratchetFailures,
} from './ratchet.mjs';
import { packageFile } from '../build-files.mjs';
import { selectTestChromium } from '../test-browser.mjs';

const { values } = parseArgs({ options: {
  check: { type: 'boolean' }, chrome: { type: 'boolean' }, 'chrome-data': { type: 'string' },
  'update-baseline': { type: 'boolean' },
} });
const baselineFile = fileURLToPath(new URL('./baseline.json', import.meta.url));
let baseline = parseBaseline(await readFile(baselineFile, 'utf8'));
const testChromium = values.chrome && !values['chrome-data'] ? await selectTestChromium() : undefined;
const { createCoverageMap } = coverage;
const root = fileURLToPath(new URL('../../', import.meta.url));
const output = join(root, 'dist/coverage');
const runtime = runtimeFiles(root);
const buildFiles = new Set(releaseSources.map((file) => join(root, file)));
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'ainsep-coverage-')));
const nodeOptions = [process.env.NODE_OPTIONS, '--enable-source-maps', `--import=${new URL('./register.mjs', import.meta.url).href}`]
  .filter(Boolean).join(' ');

function run(command, args, { cwd, env }) {
  const child = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${child.status ?? child.signal}).`);
}

// This is CI's only unit run. Measure coverage even when a test fails, so one run reports both; the exit code stays failed.
function runTests(env) {
  try {
    run('npm', ['test'], { cwd: root, env });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function rawMap(directory) {
  const map = createCoverageMap({});
  const files = await readdir(directory);
  assert.ok(files.length > 0, `No test coverage collected in ${directory}.`);
  for (const file of files) map.merge(JSON.parse(await readFile(join(directory, file), 'utf8')));
  return map;
}

async function prepareInstrumentation(directory, files) {
  const instrumenter = instrument.createInstrumenter();
  const inventory = createCoverageMap({});
  for (const file of files) {
    const cached = join(directory, relative(root, file));
    await mkdir(dirname(cached), { recursive: true });
    const instrumented = instrumenter.instrumentSync(await readFile(file, 'utf8'), file);
    await writeFile(cached, instrumented);
    inventory.addFileCoverage(instrumenter.lastFileCoverage());
  }
  return inventory;
}

function writeReport(map, name) {
  const dir = join(output, name);
  const context = report.createContext({ dir, coverageMap: map });
  console.log(`\n${name} coverage`);
  for (const type of ['text', 'text-summary', 'json', 'lcovonly', 'html']) reporters.create(type).execute(context);
}

async function mergeProbe(map, script, sourceFiles) {
  const probe = script.functions.find(({ functionName }) => sourceFiles.has(functionName));
  if (!probe) return false;
  const file = sourceFiles.get(probe.functionName);
  const { startOffset, endOffset } = probe.ranges[0];
  const body = script.source.slice(startOffset, endOffset);
  const source = await readFile(file, 'utf8');
  const offset = source.indexOf(body);
  if (!body || offset < 0 || source.lastIndexOf(body) !== offset) return false;

  const converter = v8toIstanbul(file);
  await converter.load();
  // A serialized probe covers only its verified source span. Zero the surrounding file first.
  converter.applyCoverage([{ functionName: '(empty-report)', ranges: [{ startOffset: 0, endOffset: source.length, count: 0 }] }]);
  const shift = offset - startOffset;
  converter.applyCoverage(script.functions.filter(({ ranges }) =>
    ranges[0].startOffset >= startOffset && ranges[0].endOffset <= endOffset,
  ).map((fn) => ({ ...fn, ranges: fn.ranges.map((range) => ({
    ...range, startOffset: range.startOffset + shift, endOffset: range.endOffset + shift,
  })) })));
  const result = converter.toIstanbul();
  result[file].all = false;
  map.merge(result);
  return true;
}

async function readChromeRecordings() {
  const recordings = values['chrome-data'] ?? join(scratch, 'chrome.json');
  if (!values['chrome-data']) {
    run(process.execPath, ['scripts/build.mjs', '--browser', 'chrome', '--mode', 'release'], { cwd: root });
    run(process.execPath, ['test/e2e/smoke.mjs'], {
      cwd: root,
      env: { AINSEP_CHROME_COVERAGE: recordings, AINSEP_CHROME: testChromium },
    });
  }
  return JSON.parse(await readFile(recordings, 'utf8'));
}

function chromeScriptFile(url, files) {
  if (url.startsWith('chrome-extension://')) return files.get(new URL(url).pathname);
}

async function mergeChromeModule(map, file, functions) {
  const converter = v8toIstanbul(file);
  await converter.load();
  converter.applyCoverage(functions);
  map.merge(converter.toIstanbul());
}

async function collectChromeCoverage(contexts, chromeFiles, extension) {
  const map = createCoverageMap({});
  const files = new Map(chromeFiles.map((file) => ['/' + packageFile(relative(extension, file), 'chrome'), file]));
  const sourceFiles = new Map([
    ['renderAgentGlow', join(extension, 'core/page/agent-glow.js')],
    ['operateOnDocument', join(extension, 'core/page/page.js')],
    ['pageMetricsEntry', join(extension, 'core/page/page-metrics.js')],
    ['frameGeometry', join(extension, 'core/page/frame-geometry.js')],
    ['evaluateRequestedPageScript', join(extension, 'core/page/evaluate.js')],
    ...['pageRequestControl', 'fetchDocumentRequest', 'listDocumentTools', 'callDocumentTool'].map((name) =>
      [name, join(extension, 'core/page/page-request.js')]),
    ['observeVisualPointer', join(extension, 'chrome/visual/visual-pointer.js')],
  ]);
  let mappedProbes = 0;
  for (const { scripts } of contexts) {
    for (const script of scripts) {
      if (script.source) {
        mappedProbes += Number(await mergeProbe(map, script, sourceFiles));
        continue;
      }
      const file = chromeScriptFile(script.url, files);
      if (file) await mergeChromeModule(map, file, script.functions);
    }
  }
  return { map, mappedProbes };
}

async function measureChrome() {
  const { contexts, missingContexts, unmappedScripts } = await readChromeRecordings();
  const extension = join(root, 'src');
  const chromeFiles = runtime.filter((file) => /^(chrome|core|protocol|webext)\//.test(relative(extension, file)));
  const { map, mappedProbes } = await collectChromeCoverage(contexts, chromeFiles, extension);
  assert.ok(map.files().length > 0, 'Chrome smoke collected no extension-module coverage.');
  writeReport(map, 'chrome-smoke-v8');
  const absent = chromeFiles.filter((file) => !map.data[file]).map((file) => relative(root, file));
  console.log('Chrome coverage contains URL-mapped V8 ranges. The list below identifies modules without mapped ranges.');
  console.log(absent.join('\n'));
  if (mappedProbes) console.log(`${mappedProbes} injected probes matched their original sources.`);
  if (unmappedScripts > mappedProbes) console.log(`${unmappedScripts - mappedProbes} anonymous scripts, including fixture and harness code, were left unattributed.`);
  if (missingContexts.length) console.log('Unavailable Chrome contexts\n' + missingContexts.join('\n'));
  await writeFile(join(output, 'chrome-smoke-v8', 'measurement.json'), JSON.stringify({
    unmeasuredModules: absent, mappedProbes, unattributedScripts: unmappedScripts - mappedProbes,
    missingContexts, contexts: contexts.map(({ label }) => label),
  }, null, 2) + '\n');
  return map;
}

try {
  const testsRaw = join(scratch, 'tests');
  const buildRaw = join(scratch, 'build');
  const buildSource = join(scratch, 'checkout');
  const prepared = join(scratch, 'instrumented');
  const instrumentedEnv = { NODE_OPTIONS: nodeOptions, AINSEP_COVERAGE_INSTRUMENTED: prepared };
  await Promise.all([mkdir(testsRaw), mkdir(buildRaw), mkdir(join(buildSource, 'scripts'), { recursive: true })]);
  const inventory = await prepareInstrumentation(prepared, [...runtime, ...buildFiles]);
  runTests({ ...instrumentedEnv, AINSEP_COVERAGE_RAW: testsRaw });
  const { tests, releaseTests } = partitionTestCoverage(await rawMap(testsRaw), runtime, {
    buildFiles,
    fileCoverageFor: (file) => inventory.fileCoverageFor(file),
  });
  writeReport(tests, 'node-runtime');
  const measured = { 'node-runtime': measuredPercentages(tests) };

  const releaseCheckout = [
    'apps',
    'src',
    'agent-plugin',
    'docs',
    'package.json',
    'README.md',
    'scripts/test-browser.mjs',
    'scripts/lint-firefox.mjs',
    'scripts/cli-entry.mjs',
    ...releaseSources,
  ];
  await Promise.all(
    releaseCheckout.map((source) => cp(join(root, source), join(buildSource, source), { recursive: true })),
  );
  await symlink(join(root, 'node_modules'), join(buildSource, 'node_modules'), 'dir');
  run(process.execPath, ['scripts/release.mjs'], {
    cwd: buildSource,
    env: { ...instrumentedEnv, AINSEP_COVERAGE_RAW: buildRaw, AINSEP_COVERAGE_SOURCE: buildSource },
  });
  const dist = join(buildSource, 'dist/release');
  const version = JSON.parse(await readFile(join(buildSource, 'package.json'), 'utf8')).version;
  const releaseName = `ainsep-in-browsers-${version}`;
  const checksums = (await readFile(join(dist, releaseName + '.sha256'), 'utf8')).trim().split('\n');
  assert.equal(checksums.length, 4);
  for (const extension of ['chrome.zip', 'firefox.xpi', 'agent-plugin.zip', 'portable.zip']) {
    const name = `${releaseName}-${extension}`;
    const digest = createHash('sha256').update(await readFile(join(dist, name))).digest('hex');
    assert.ok(checksums.includes(`${digest}  ${name}`), `Missing or invalid checksum for ${name}.`);
  }
  const build = await rawMap(buildRaw);
  build.filter((file) => buildFiles.has(file));
  for (const file of buildFiles) assert.ok(build.data[file], `The release builder produced no coverage for ${file}.`);
  build.merge(releaseTests);
  writeReport(build, 'release-build');
  measured['release-build'] = measuredPercentages(build);
  const chrome = values.chrome || values['chrome-data'] ? await measureChrome() : undefined;
  if (chrome) measured['chrome-smoke-v8'] = measuredPercentages(chrome);

  const perFile = combinedPerFilePercentages(tests, build, root);
  if (values['update-baseline'] && !process.exitCode) {
    baseline = raisedBaseline(measured, baseline);
    await writeFile(baselineFile, JSON.stringify(baseline, null, 2) + '\n');
    console.log(`Raised the coverage baseline where coverage improved: ${relative(root, baselineFile)}`);
  }
  console.log('\nMeasured coverage (floored)\n' + JSON.stringify(measured, null, 2));
  if (values.check) {
    console.log(perFileCoverageLine(perFile));
    const failures = [...ratchetFailures(measured, baseline), ...perFileFailures(perFile)];
    if (failures.length) {
      console.error('Coverage requirements in scripts/coverage/baseline.json were not met.\n' + failures.join('\n'));
      process.exitCode = 1;
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
