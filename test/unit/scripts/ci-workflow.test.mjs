import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL('../../../' + path, import.meta.url), 'utf8');

test('the coverage run is the one CI unit run, and failing tests still reach the threshold check', async () => {
  const [workflow, harness] = await Promise.all([
    read('.github/workflows/ci.yml'),
    read('scripts/coverage/coverage.mjs'),
  ]);
  assert.match(workflow, /^ {6}- run: npm run test:coverage:check$/m);
  assert.doesNotMatch(workflow, /run: npm test$/m);
  assert.match(harness, /run\('npm', \['test'\], \{ cwd: root, env \}\);\n {2}\} catch/);
  assert.match(harness, /console\.error\(error\.message\);\n {4}process\.exitCode = 1;/);
});

test('manual runs cannot cancel branch runs, and runs on main share no group', async () => {
  const workflow = await read('.github/workflows/ci.yml');
  assert.match(workflow, /github\.ref == 'refs\/heads\/main' && github\.run_id \|\|/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch' && 'manual' \|\| 'auto', github\.head_ref/);
  assert.match(workflow, /^ {2}cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}$/m);
});

test('every CI browser install uses the one pinned version', async () => {
  const workflow = await read('.github/workflows/ci.yml');
  // A full version number, never a moving channel such as "stable" or "latest".
  assert.equal(workflow.match(/^\s+CFT_VERSION: \d+\.\d+\.\d+\.\d+$/gm)?.length, 1);
  assert.equal(workflow.match(/^\s+FIREFOX_VERSION: stable_\d+\.\d+(\.\d+)?$/gm)?.length, 1);
  const installs = [...workflow.matchAll(/@puppeteer\/browsers install (\S+)/g)].map(([, target]) => target);
  assert.ok(installs.length > 0);
  for (const target of installs) assert.match(target, /^"(chrome@\$\{CFT|firefox@\$\{FIREFOX)_VERSION\}"$/);
});
