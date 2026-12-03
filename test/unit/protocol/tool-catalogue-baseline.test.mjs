import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { platformTools } from '../../../src/protocol/capabilities.js';

const fixture = new URL('../../fixtures/phase-1-baseline/tool-catalogues.json', import.meta.url);

test('the Chrome and Firefox tool catalogues match the Phase 1 baseline', async () => {
  const baseline = JSON.parse(await readFile(fixture, 'utf8'));
  // Round-trip through JSON so the comparison sees exactly what MCP clients receive.
  const current = JSON.parse(JSON.stringify({ chrome: platformTools('chrome'), firefox: platformTools('firefox') }));
  assert.deepEqual(current, baseline);
});
