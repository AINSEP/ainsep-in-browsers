import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('tag releases pass the repository checks before building and grant write access only to publishing', async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8');
  const [, jobs] = workflow.split(/^jobs:\s*$/m);
  const [, build, publish] = jobs.split(/^ {2}(?:build|publish):\s*$/m);
  assert.ok(build && publish, 'build and publish are distinct jobs');
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(build, /contents:\s*write|continue-on-error|if:\s*always\(\)/);
  const steps = [...build.matchAll(/^\s+- run: (.+)$/gm)].map(([, command]) => command);
  assert.ok(steps.includes('npm run build'));
  assert.deepEqual(steps.slice(0, steps.indexOf('npm run build')), [
    'npm ci',
    'npm test',
    'npm run lint',
    'npm run format:check',
  ]);
  assert.match(build, /uses: actions\/upload-artifact@v4/);
  assert.doesNotMatch(build, /gh release/);
  assert.match(publish, /^ {4}needs: build$/m);
  assert.match(publish, /^ {4}permissions:\n {6}contents: write$/m);
  assert.doesNotMatch(publish, /if:\s*always\(\)|npm .*build|actions\/checkout/);
  assert.match(publish, /uses: actions\/download-artifact@v4/);
  assert.match(publish, /gh release upload/);
  assert.match(publish, /^ {6}actions: read$/m);
  const ciGate = publish.indexOf('gh run list --workflow ci.yml --commit "$GITHUB_SHA" --status success');
  assert.ok(ciGate >= 0 && ciGate < publish.indexOf('gh release'), 'CI must pass before anything is published');
});
