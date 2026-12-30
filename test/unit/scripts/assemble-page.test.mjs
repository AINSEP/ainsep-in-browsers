import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { writePage } from '../../../scripts/assemble-page.mjs';

test('the injected page module matches its source parts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainsep-page-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const generated = pathToFileURL(join(directory, 'page.js'));
  await writePage(generated);
  const page = new URL('../../../src/core/page/page.js', import.meta.url);
  assert.ok(
    (await readFile(page, 'utf8')) === (await readFile(generated, 'utf8')),
    'Run node scripts/assemble-page.mjs.',
  );
});
