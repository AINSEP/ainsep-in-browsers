import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bridgeVersion } from '../../../src/protocol/tools.js';

const plugin = new URL('../../../agent-plugin/ainsep-browser/', import.meta.url);
const entry = fileURLToPath(new URL('launch-mcp.mjs', plugin));

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ainsep-plugin-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, '.local/share/ainsep/companion.json');
  await mkdir(dirname(file), { recursive: true });
  const companion = join(home, 'installed companion.mjs');
  return {
    companion,
    publish: (record) =>
      writeFile(
        file,
        JSON.stringify({ schema: 1, node: process.execPath, entry: companion, bridgeVersion, ...record }),
      ),
    run: (args = [], stdin = '') =>
      spawnSync(process.execPath, [entry, ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home },
        input: stdin,
      }),
  };
}

test('the plugin launch config points at its discovery launcher', async () => {
  const { mcpServers } = JSON.parse(await readFile(new URL('mcp.json', plugin), 'utf8'));
  assert.deepEqual(mcpServers['ainsep-browser'], {
    type: 'stdio',
    command: 'node',
    args: ['${PLUGIN_ROOT}/launch-mcp.mjs'],
  });
});

test('the plugin runs the installed companion and forwards MCP input, flags and exit status', async (t) => {
  const setup = await fixture(t);
  await writeFile(
    setup.companion,
    `
    import { readFileSync } from 'node:fs';
    console.log(JSON.stringify({ args: process.argv.slice(2), input: readFileSync(0, 'utf8') }));
    process.exitCode = 5;
  `,
  );
  await setup.publish();
  const result = setup.run(['--browser', 'firefox', '--profile', 'work'], 'MCP input\n');
  assert.equal(result.status, 5, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    args: ['mcp', '--browser', 'firefox', '--profile', 'work'],
    input: 'MCP input\n',
  });
});

test('the plugin explains how to install or update and keeps stdout clear on startup failure', async (t) => {
  const setup = await fixture(t);
  for (const [record, message] of [
    [undefined, /No AINSEP companion is registered/],
    [{ bridgeVersion: 0 }, /Update AINSEP.*bridge version/],
    [{ entry: './bundled-companion.mjs' }, /Invalid AINSEP companion discovery file/],
    [{ node: '/missing/ainsep-node' }, /Could not start the installed AINSEP companion/],
  ]) {
    if (record) await setup.publish(record);
    const result = setup.run();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
    assert.match(result.stderr, /github\.com\/AINSEP\/ainsep-in-browsers.*npm ci and npm run build:dev/);
    assert.match(result.stderr, /node src\/companion\/ainsep\.mjs install <extension-id>/);
  }
});
