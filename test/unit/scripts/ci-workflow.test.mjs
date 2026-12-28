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
