import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { tools } from '../../../src/protocol/tools.js';

test('the UI parity list describes every MCP tool in protocol order', async () => {
  const entries = JSON.parse(await readFile(new URL('../../../docs/tool-ui-parity.json', import.meta.url), 'utf8'));
  assert.deepEqual(
    entries.map(({ tool }) => tool),
    tools.map(({ name }) => name),
    'list each exported MCP tool exactly once and in protocol order, with no extra entries',
  );
  for (const { tool, ui, reason } of entries) {
    assert.ok(
      [ui, reason].some((value) => typeof value === 'string' && value.trim()),
      `${tool} needs a non-empty UI equivalent or a reason why it has none`,
    );
  }
});
