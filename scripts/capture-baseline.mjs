import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import coverage from 'istanbul-lib-coverage';
import * as prettier from 'prettier';
import { platformTools } from '../apps/chrome-extension/protocol/capabilities.js';
import { ainsepVersion } from '../apps/chrome-extension/protocol/tools.js';
import { measuredPercentages } from './coverage/ratchet.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = join(root, 'test/fixtures/phase-1-baseline');
const archivePrefix = `ainsep-in-browsers-${ainsepVersion}`;
const archiveSuffixes = ['agent-plugin.zip', 'chrome.zip', 'firefox.xpi', 'portable.zip'];

const readme = `# Phase 1 baseline

Captured from commit \`4cfafda\` with Node.js \`24.2.0\` and npm \`11.19.0\`.

- \`chrome-manifest.json\` and \`firefox-manifest.json\` hold the root manifests from the Chrome ZIP and Firefox XPI.
- \`archive-files.json\` lists the sorted file entries in each release archive. Later packaging steps are expected to change some paths.
- \`checks.json\` records the test totals, coverage percentages and counters, modules in each coverage report, and ESLint size warnings.
- \`tool-catalogues.json\` holds the full \`platformTools('chrome')\` and \`platformTools('firefox')\` results in their original order.

Regenerate the fixtures from the repository root with these commands.

\`\`\`sh
npm ci
node scripts/capture-baseline.mjs
\`\`\`

The script runs \`node scripts/build-release.mjs\`, \`NODE_OPTIONS=--test-reporter=tap npm run test:coverage:check\`, and \`npm run lint --silent -- --format json\`. It formats the fixtures with the repository's Prettier settings.

The browser smokes are not part of this capture. Run them separately with disposable profiles: \`npm run smoke:release\` (Playwright's bundled Chromium or Chrome for Testing) and \`npm run smoke:firefox\` (a separate Firefox). Both passed at \`4cfafda\`.

The Firefox harness checks sidebar navigation, tab sharing, approval and decline, manual handoff, stale references, native reconnect with a fresh share, and Stop.
`;

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout);
    throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? result.signal}).`);
  }
  return result.stdout;
}

function releaseArchive(suffix) {
  return join('dist', `${archivePrefix}-${suffix}`);
}

function archiveFiles() {
  return Object.fromEntries(
    archiveSuffixes.map((suffix) => {
      const entries = run('unzip', ['-Z1', releaseArchive(suffix)]).split('\n');
      const files = entries.filter((file) => file && !file.endsWith('/')).sort();
      return [`${archivePrefix}-${suffix}`, files];
    }),
  );
}

function releasedManifest(suffix) {
  return JSON.parse(run('unzip', ['-p', releaseArchive(suffix), 'manifest.json']));
}

function testResults(output) {
  const plan = output.match(/^1\.\.(\d+)$/m);
  const counts = [...output.matchAll(/^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/gm)];
  assert.ok(plan && counts.length === 7, 'Expected a Node test TAP plan and summary in the coverage run.');
  const summary = Object.fromEntries(counts.map(([, name, value]) => [name, Number(value)]));
  const { tests: total, ...results } = summary;
  const topLevel = Number(plan[1]);
  return { total, topLevel, nested: total - topLevel, ...results };
}

async function coverageResults(report) {
  const raw = await readFile(join(root, 'dist/coverage', report, 'coverage-final.json'), 'utf8');
  const map = coverage.createCoverageMap(JSON.parse(raw));
  const summary = map.getCoverageSummary();
  const percentages = measuredPercentages(map);
  const metrics = Object.entries(percentages).map(([metric, percent]) => {
    const { covered, total } = summary[metric];
    return [metric, { covered, total, percent }];
  });
  return {
    ...Object.fromEntries(metrics),
    modules: map
      .files()
      .map((file) => relative(root, file))
      .sort(),
  };
}

function lintResults() {
  const reports = JSON.parse(run('npm', ['run', 'lint', '--silent', '--', '--format', 'json']));
  const warnings = reports.reduce((total, { warningCount }) => total + warningCount, 0);
  const functions = reports.flatMap(({ filePath, messages }) =>
    messages
      .filter(({ ruleId }) => ruleId === 'max-lines-per-function')
      .map(({ line, column, message }) => {
        const match = message.match(/^(.+) has too many lines \((\d+)\)\./);
        assert.ok(match, `Unexpected max-lines-per-function warning: ${message}`);
        const [, definition, lines] = match;
        return { file: relative(root, filePath), line, column, function: definition, lines: Number(lines) };
      }),
  );
  functions.sort((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line || a.column - b.column);
  return { warnings, maxLinesPerFunction: functions };
}

async function writeFixture(name, contents) {
  const filepath = join(fixtures, name);
  const config = await prettier.resolveConfig(filepath);
  await writeFile(filepath, await prettier.format(contents, { ...config, filepath }));
}

console.log('Building the four release archives');
run(process.execPath, ['scripts/build-release.mjs']);
console.log('Running the test suite with coverage');
const nodeOptions = [process.env.NODE_OPTIONS, '--test-reporter=tap'].filter(Boolean).join(' ');
const tests = testResults(run('npm', ['run', 'test:coverage:check'], { ...process.env, NODE_OPTIONS: nodeOptions }));
const [nodeRuntime, releaseBuild] = await Promise.all(['node-runtime', 'release-build'].map(coverageResults));
console.log('Collecting ESLint warnings');
const lint = lintResults();

const snapshots = {
  'chrome-manifest.json': releasedManifest('chrome.zip'),
  'firefox-manifest.json': releasedManifest('firefox.xpi'),
  'archive-files.json': archiveFiles(),
  'checks.json': { tests, coverage: { 'node-runtime': nodeRuntime, 'release-build': releaseBuild }, lint },
  'tool-catalogues.json': { chrome: platformTools('chrome'), firefox: platformTools('firefox') },
};
await mkdir(fixtures, { recursive: true });
await Promise.all([
  writeFixture('README.md', readme),
  ...Object.entries(snapshots).map(([name, value]) => writeFixture(name, JSON.stringify(value, null, 2))),
]);
console.log(`Wrote ${relative(root, fixtures)}`);
