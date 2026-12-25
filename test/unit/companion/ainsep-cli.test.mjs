import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { socketPath } from '../../../src/companion/companion.mjs';
import { readMessages } from '../../../src/companion/wire.mjs';
import { bridgeVersion } from '../../../src/protocol/tools.js';

const entry = new URL('../../../src/companion/ainsep.mjs', import.meta.url);
const companion = new URL('../../../src/companion/companion.mjs', import.meta.url);
const mcp = new URL('../../../src/companion/mcp.mjs', import.meta.url);
const fakes = new URL('../../fixtures/companion-sockets.mjs', import.meta.url);
const extensionId = 'a'.repeat(32);
const origin = `chrome-extension://${extensionId}/`;

function evaluate(source, { directory = '', encoding = 'utf8' } = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    encoding,
    env: { ...process.env, AINSEP_SOCKET_DIR: directory },
  });
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ain-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function runNative(directory, args = []) {
  return spawnSync(process.execPath, [fileURLToPath(entry), 'native', origin, origin, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AINSEP_SOCKET_DIR: directory },
  });
}

test('the entry check handles a missing script argument and a failed realpath', async (t) => {
  const absent = join(await temporaryDirectory(t), 'missing.mjs');
  const result = evaluate(`
    import { isMain } from ${JSON.stringify(entry.href)};
    const entry = ${JSON.stringify(entry.href)};
    console.log(isMain(entry));
    process.argv[1] = ${JSON.stringify(absent)};
    console.log(isMain(entry));
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'false\nfalse\n', 'neither process invocation names a runnable entry');
});

test('the CLI rejects incomplete native identities and extra installer IDs', () => {
  for (const [args, message] of [
    [['native'], /Chrome did not identify the registered Ainsep extension/],
    [['native-firefox'], /Firefox did not identify the registered Ainsep add-on and host manifest/],
    [['native-firefox', 'x@y'], /Firefox did not identify the registered Ainsep add-on and host manifest/],
    [['install', extensionId, extensionId, '--dry-run'], /Pass one Ainsep extension ID/],
  ]) {
    const result = spawnSync(process.execPath, [fileURLToPath(entry), ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1, 'invalid CLI arguments fail before starting a native host or installer');
    assert.match(result.stderr, message, 'the CLI reports the applicable argument error');
  }
});

test('the Firefox entry rejects a missing manifest even with a matching add-on ID', () => {
  const result = evaluate(`
    import { main } from ${JSON.stringify(entry.href)};
    await main(['native-firefox', 'x@y', undefined, '/fixture/host.json', 'x@y']);
  `);
  assert.equal(result.status, 1, 'the add-on identity alone cannot start the Firefox host');
  assert.match(
    result.stderr,
    /Firefox did not identify the registered Ainsep add-on and host manifest/,
    'the host requires an identified manifest as well',
  );
});

test('the CLI identifies a busy endpoint for default and named profiles', async (t) => {
  const directory = await temporaryDirectory(t);
  for (const [alias, endpoint] of [
    [undefined, ''],
    ['work', ' for profile “work”'],
  ]) {
    const listener = createServer();
    listener.listen(socketPath(alias, directory));
    await once(listener, 'listening');
    t.after(() => new Promise((resolve) => listener.close(resolve)));
    const result = runNative(directory, alias ? ['--profile', alias] : []);
    assert.equal(result.status, 1, 'a busy endpoint fails native startup');
    assert.equal(
      result.stderr,
      `An Ainsep companion is already listening${endpoint}. Disconnect that companion or choose a different alias.\n`,
      'the error names the selected endpoint if it has an alias',
    );
  }
});

test('the CLI reports a non-socket endpoint and a bind permission error directly', async (t) => {
  const directory = await temporaryDirectory(t);
  const socket = socketPath(undefined, directory);
  await writeFile(socket, 'keep');
  const nonSocket = runNative(directory);
  assert.equal(nonSocket.status, 1);
  assert.equal(nonSocket.stderr, `The path ${socket} exists and is not a companion socket.\n`);
  assert.equal(await readFile(socket, 'utf8'), 'keep');

  const restricted = join(directory, 'restricted');
  await mkdir(restricted, { mode: 0o500 });
  try {
    const denied = runNative(restricted);
    assert.equal(denied.status, 1);
    assert.equal(denied.stderr, `listen EACCES: permission denied ${socketPath(undefined, restricted)}\n`);
  } finally {
    await chmod(restricted, 0o700);
  }
});

test('the Firefox native entry and default services start and close against fake sockets', async (t) => {
  const directory = await temporaryDirectory(t);
  await writeFile(join(directory, 'bridge.sock'), '');
  await writeFile(join(directory, 'firefox-bridge.sock'), '');
  const manifest = join(directory, 'firefox-manifest.json');
  const addon = 'ainsep-in-firefox@ainsep.local';
  const result = evaluate(
    `
      import net from 'node:net';
      import { main } from ${JSON.stringify(entry.href)};
      import { startCompanion } from ${JSON.stringify(companion.href)};
      import { serveMcp } from ${JSON.stringify(mcp.href)};
      import { FakeServer } from ${JSON.stringify(fakes.href)};
      net.createServer = (accept) => new FakeServer(accept);
      (await startCompanion({ socketDirectory: process.env.AINSEP_SOCKET_DIR })).close();
      serveMcp().close();
      const manifest = ${JSON.stringify(manifest)};
      const addon = ${JSON.stringify(addon)};
      await main(['native-firefox', addon, manifest, manifest, addon]);
      process.emit('SIGTERM');
    `,
    { directory, encoding: 'buffer' },
  );
  assert.equal(result.status, 0, String(result.stderr));
  const output = new PassThrough();
  const messages = [];
  readMessages(output, {
    native: true,
    onMessage: (message) => messages.push(message),
    onError: (error) => assert.fail(error.message),
  });
  output.end(result.stdout);
  const hello = { type: 'hello', version: bridgeVersion, confirmsReady: true, keychain: process.platform === 'darwin' };
  assert.deepEqual(messages, [hello, hello], 'both the default and the Firefox hosts send a native hello frame');
});

test('the MCP CLI uses the Unix UID for both an unset and an empty socket directory', () => {
  for (const unset of [false, true]) {
    const result = evaluate(`
      import assert from 'node:assert/strict';
      import net from 'node:net';
      import { PassThrough } from 'node:stream';
      import { main } from ${JSON.stringify(entry.href)};
      ${unset ? 'delete process.env.AINSEP_SOCKET_DIR;' : ''}
      const input = new PassThrough();
      Object.defineProperty(process, 'stdin', { value: input });
      const sockets = [];
      net.createConnection = (socket) => {
        sockets.push(socket);
        throw new Error('Fixture stops before opening a socket');
      };
      await main(['mcp']);
      for (const request of [
        { method: 'initialize', id: 1 },
        { method: 'tools/call', id: 2, params: { name: 'browser_list_tabs', arguments: {} } },
      ]) {
        input.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\\n'));
      }
      assert.deepEqual(sockets, ['/tmp/ainsep-' + process.getuid() + '/bridge.sock']);
    `);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('the companion and CLI fail when the OS supplies no Unix UID', () => {
  const result = evaluate(`
    import assert from 'node:assert/strict';
    import { main } from ${JSON.stringify(entry.href)};
    import { startCompanion } from ${JSON.stringify(companion.href)};
    delete process.getuid;
    await assert.rejects(startCompanion(), { message: 'Ainsep requires a local Unix socket directory.' });
    await main(['mcp']);
  `);
  assert.equal(result.status, 1, 'socket selection requires a Unix UID');
  assert.equal(result.stderr, 'Ainsep requires a local Unix socket directory.\n');
});

test('the Linux install CLI uses XDG_CONFIG_HOME or the home config directory', () => {
  const result = evaluate(`
    import { main } from ${JSON.stringify(entry.href)};
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.HOME = '/fixture/home';
    const plans = [];
    console.log = (message) => plans.push(JSON.parse(message));
    for (const configHome of [undefined, '', '/fixture/xdg']) {
      if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = configHome;
      await main(['install', ${JSON.stringify(extensionId)}, '--dry-run']);
    }
    process.stdout.write(JSON.stringify(plans));
  `);
  assert.equal(result.status, 0, result.stderr);
  const plans = JSON.parse(result.stdout);
  const manifest = 'google-chrome/NativeMessagingHosts/com.ainsep.browser.json';
  assert.deepEqual(
    plans.map((plan) => plan.manifest),
    [`/fixture/home/.config/${manifest}`, `/fixture/home/.config/${manifest}`, `/fixture/xdg/${manifest}`],
  );
  for (const plan of plans) assert.equal(plan.launcher, '/fixture/home/.local/share/ainsep/chrome-native-host');
});

test('locate only prints installed discovery JSON, and uninstall keeps the shared runtime discoverable', async (t) => {
  const home = await temporaryDirectory(t);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: '' };
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(entry), ...args], { encoding: 'utf8', env });
  const file = join(home, '.local/share/ainsep/companion.json');
  const before = run('locate');
  assert.equal(before.status, 1);
  assert.equal(before.stdout, '');
  assert.match(
    before.stderr,
    /No AINSEP companion is registered.*node src\/companion\/ainsep\.mjs install <extension-id>/,
  );
  const endpoint = ['--browser', 'chromium', '--profile', 'work'];
  const installArgs = ['install', extensionId, ...endpoint];
  assert.equal(run(...installArgs, '--dry-run').status, 0);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const installed = run(...installArgs);
  assert.equal(installed.status, 0, installed.stderr);
  const found = run('locate');
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stderr, '');
  assert.equal(found.stdout, await readFile(file, 'utf8'));
  assert.deepEqual(JSON.parse(found.stdout).browsers, [
    {
      name: 'chromium',
      alias: 'work',
      manifest: join(home, '.config/chromium/NativeMessagingHosts/com.ainsep.browser.work.json'),
    },
  ]);
  const uninstalled = run('uninstall', ...endpoint);
  assert.equal(uninstalled.status, 0, uninstalled.stderr);
  const after = run('locate');
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(JSON.parse(after.stdout), { ...JSON.parse(found.stdout), browsers: [] });
});
