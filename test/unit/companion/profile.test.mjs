import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { profileNativeHostName, validateProfileAlias } from '../../../src/protocol/profile.js';
import { socketPath } from '../../../src/companion/companion.mjs';
import { installPlan, registerChrome } from '../../../src/companion/install.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';

const extensionId = 'a'.repeat(32);
const extensionOrigin = `chrome-extension://${extensionId}/`;
const entry = fileURLToPath(new URL('../../../src/companion/ainsep.mjs', import.meta.url));

test('profile aliases resolve to distinct host names and length-bounded socket paths', () => {
  assert.equal(validateProfileAlias(), '');
  assert.equal(validateProfileAlias('work_2'), 'work_2');
  for (const invalid of ['default', 'Work', 'work-team', 'work.team', '1work', 'a'.repeat(25), ' ', 'work\n', '../work', null]) {
    assert.throws(() => validateProfileAlias(invalid), /profile alias/);
  }
  assert.equal(profileNativeHostName(), 'com.ainsep.browser');
  assert.equal(profileNativeHostName('work_2'), 'com.ainsep.browser.work_2');
  assert.equal(socketPath(undefined, '/tmp/socket fixture'), '/tmp/socket fixture/bridge.sock');
  assert.equal(socketPath('work_2', '/tmp/socket fixture'), '/tmp/socket fixture/bridge-work_2.sock');
  assert.throws(() => socketPath('work', 'relative'), /Unix socket directory/);
  assert.equal(Buffer.byteLength(socketPath('abc', `/${'p'.repeat(86)}`)), 103);
  assert.throws(() => socketPath('abc', `/${'é'.repeat(44)}`), /socket path is too long/);
});

test('the CLI rejects invalid explicit profile values before starting a host or MCP session', () => {
  for (const args of [
    ['mcp', '--profile'], ['mcp', '--profile', ''], ['mcp', '--profile', 'default'],
    ['install', extensionId, '--profile', '../other'],
  ]) {
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /profile|alias/);
  }
});

test('named native launchers and MCP clients coexist without sharing or falling back to another profile', async (t) => {
  const directory = await mkdtemp('/tmp/ainsep-profile-');
  const fixtureHome = path.join(directory, 'fixture user');
  const sockets = path.join(directory, 'sockets');
  const env = { ...process.env, AINSEP_SOCKET_DIR: sockets };
  const children = [];
  t.after(async () => {
    for (const { child } of children) {
      if (child.exitCode !== null) continue;
      child.stdin.end();
      child.kill();
    }
    await Promise.all(children.map(({ closed }) => closed));
    await rm(directory, { recursive: true, force: true });
  });

  function launch(command, args) {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const run = { child, closed: once(child, 'close'), errors: '' };
    child.stderr.on('data', (chunk) => { run.errors += chunk; });
    children.push(run);
    return run;
  }

  async function replyFor(run, reply) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const message = reply();
      if (message) return message;
      if (run.child.exitCode !== null) break;
      await delay(20);
    }
    assert.fail(`The CLI did not respond. ${run.errors}`);
  }

  const plans = new Map();
  for (const profile of ['', 'work', 'personal']) {
    const plan = installPlan({ extensionId, entry, profile, home: fixtureHome, configHome: path.join(fixtureHome, '.config') });
    await registerChrome(plan);
    plans.set(profile, plan);
  }
  const defaultPlan = plans.get('');
  assert.equal(defaultPlan.config.name, 'com.ainsep.browser');
  assert.equal(path.basename(defaultPlan.launcher), 'chrome-native-host');
  assert.equal(path.basename(defaultPlan.manifest), 'com.ainsep.browser.json');
  assert.deepEqual(JSON.parse(await readFile(defaultPlan.manifest, 'utf8')), defaultPlan.config);
  assert.match(await readFile(defaultPlan.launcher, 'utf8'), /bridge-\d+\/src\/companion\/ainsep\.mjs/);
  assert.equal(new Set([...plans.values()].map(({ manifest }) => manifest)).size, 3);
  assert.equal(new Set([...plans.values()].map(({ launcher }) => launcher)).size, 3);

  const callsByProfile = new Map();
  await Promise.all([...plans].map(async ([profile, plan]) => {
    assert.deepEqual(plan.config.allowed_origins, [extensionOrigin]);
    // Run the generated script under its declared interpreter in this Node-only fixture.
    const run = launch('/bin/sh', [plan.launcher, extensionOrigin]);
    const calls = [];
    callsByProfile.set(profile, calls);
    let hello;
    readMessages(run.child.stdout, { native: true, onError: assert.fail, onMessage(message) {
      if (message.type === 'hello') {
        run.child.stdin.write(encodeMessage({ type: 'ready', version: message.version }, true));
        hello = message;
      } else if (message.type === 'call') {
        calls.push(message.name);
        run.child.stdin.write(encodeMessage({ type: 'result', id: message.id, result: { fixture: profile || 'default' } }, true));
      }
    } });
    await replyFor(run, () => hello);
    const socket = await stat(socketPath(profile, sockets));
    assert.equal(socket.isSocket(), true);
    assert.equal(socket.mode & 0o777, 0o600);
  }));

  async function fromMcp(profile) {
    const args = [entry, 'mcp', ...(profile ? ['--profile', profile] : [])];
    const run = launch(process.execPath, args);
    const replies = new Map();
    readMessages(run.child.stdout, { onError: assert.fail, onMessage: (message) => replies.set(message.id, message) });
    async function rpc(id, method, params) {
      run.child.stdin.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
      return (await replyFor(run, () => replies.get(id))).result;
    }
    await rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
    return rpc(2, 'tools/call', { name: 'browser_list_tabs' });
  }

  const [legacy, work, personal, missing] = await Promise.all(['', 'work', 'personal', 'missing'].map(fromMcp));
  assert.deepEqual(legacy.structuredContent, { fixture: 'default' });
  assert.deepEqual(work.structuredContent, { fixture: 'work' });
  assert.deepEqual(personal.structuredContent, { fixture: 'personal' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /profile “missing”/);
  for (const calls of callsByProfile.values()) assert.deepEqual(calls, ['browser_list_tabs']);
});
