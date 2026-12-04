import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAsEntryPoint } from '../../../scripts/cli-entry.mjs';

test('a CLI runs only for its own entry path and receives the remaining arguments', async () => {
  const entry = join(process.cwd(), 'example.mjs');
  const url = pathToFileURL(entry);
  const calls = [];
  const main = async (args) => {
    calls.push(args);
    return 'done';
  };
  assert.equal(runAsEntryPoint(url, main), undefined, 'the actual test entry skips this CLI');
  assert.equal(runAsEntryPoint(url, main, ['node']), undefined, 'a process with no entry skips the CLI');
  assert.equal(runAsEntryPoint(url, main, ['node', 'other.mjs']), undefined, 'imports skip the CLI');
  assert.equal(
    await runAsEntryPoint(url, main, ['node', relative(process.cwd(), entry), '--watch']),
    'done',
    'the CLI returns the main promise to its caller',
  );
  assert.deepEqual(calls, [['--watch']], 'only the matching invocation reached main');
});

test('entry paths are compared through symlinks and a missing entry is skipped', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainsep-cli-entry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const entry = join(directory, 'entry.mjs');
  const link = join(directory, 'link.mjs');
  await writeFile(entry, '');
  await symlink(entry, link);

  const main = (args) => args;
  assert.deepEqual(
    runAsEntryPoint(pathToFileURL(entry), main, ['node', link, '--watch']),
    ['--watch'],
    'a symlink in argv points to the real CLI entry',
  );
  assert.deepEqual(
    runAsEntryPoint(pathToFileURL(link), main, ['node', entry, '--watch']),
    ['--watch'],
    'a symlink in the module URL points to the real CLI entry',
  );
  assert.equal(
    runAsEntryPoint(pathToFileURL(entry), main, ['node', join(directory, 'missing.mjs')]),
    undefined,
    'a missing argv entry skips the CLI without throwing',
  );
});
