import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { socketPath } from '../../../src/companion/companion.mjs';
import { installPlan, registerBrowser } from '../../../src/companion/install.mjs';
import {
  browserTarget,
  browserTargetNames,
  launcherName,
  socketName,
  targetPlatform,
} from '../../../src/companion/registration/targets.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { firefoxAddonId } from '../../../src/protocol/targets.js';

const extensionId = 'a'.repeat(32);
const origin = `chrome-extension://${extensionId}/`;
const entry = fileURLToPath(new URL('../../../src/companion/ainsep.mjs', import.meta.url));
const shim = fileURLToPath(new URL('../../../apps/chrome-native-host/ainsep.mjs', import.meta.url));
const chromiumFamily = ['chrome', 'chromium', 'chrome-for-testing'];
const plan = (options) =>
  installPlan({ extensionId, entry, home: '/home/user', platform: 'linux', configHome: '', ...options });

test('install targets map to their engine and reject unknown browsers', () => {
  assert.deepEqual(browserTargetNames, ['chrome', 'chromium', 'chrome-for-testing', 'firefox']);
  assert.equal(browserTarget().name, 'chrome');
  assert.deepEqual(
    browserTargetNames.map((name) => targetPlatform(name)),
    ['chrome', 'chrome', 'chrome', 'firefox'],
  );
  for (const invalid of ['edge', 'Chrome', 'toString', '']) {
    assert.throws(() => browserTarget(invalid), /Choose chrome, chromium, chrome-for-testing, firefox/);
  }
});

test('launcher and socket names are unique per browser and alias and keep the earlier Chrome and Firefox names', () => {
  const names = browserTargetNames.flatMap((browser) =>
    ['', 'work', 'chromium', 'firefox'].map((alias) => [launcherName(browser, alias), socketName(browser, alias)]),
  );
  assert.equal(new Set(names.map(([launcher]) => launcher)).size, names.length);
  assert.equal(new Set(names.map(([, socket]) => socket)).size, names.length);
  assert.equal(launcherName('chrome', ''), 'chrome-native-host');
  assert.equal(launcherName('firefox', 'work'), 'firefox-native-host-work');
  assert.equal(launcherName('chrome-for-testing', 'work'), 'chrome-for-testing-native-host-work');
  assert.equal(socketName('chrome', ''), 'bridge.sock');
  assert.equal(socketName('firefox', 'work'), 'firefox-bridge-work.sock');
  assert.equal(socketName('chromium', ''), 'chromium-bridge.sock');
  assert.equal(
    socketPath('work', '/tmp/ainsep-test', 'chrome-for-testing'),
    '/tmp/ainsep-test/chrome-for-testing-bridge-work.sock',
  );
  assert.throws(() => socketPath('', '/tmp/ainsep-test', 'edge'), /Choose/);
});

test('each Chromium-family target registers in its own default Native Messaging directory', () => {
  const linux = {
    chrome: '/home/user/.config/google-chrome/NativeMessagingHosts',
    chromium: '/home/user/.config/chromium/NativeMessagingHosts',
    'chrome-for-testing': '/home/user/.config/google-chrome-for-testing/NativeMessagingHosts',
  };
  const darwin = {
    chrome: '/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts',
    chromium: '/Users/me/Library/Application Support/Chromium/NativeMessagingHosts',
    'chrome-for-testing': '/Users/me/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts',
  };
  for (const browser of chromiumFamily) {
    const result = plan({ browser });
    assert.equal(result.manifest, `${linux[browser]}/com.ainsep.browser.json`);
    assert.equal(result.launcher, `/home/user/.local/share/ainsep/${launcherName(browser, '')}`);
    assert.deepEqual(result.config.allowed_origins, [origin]);
    assert.equal(result.config.path, result.launcher);
    assert.equal(
      plan({ browser, platform: 'darwin', home: '/Users/me' }).manifest,
      `${darwin[browser]}/com.ainsep.browser.json`,
    );
    assert.equal(
      plan({ browser, configHome: '/xdg' }).manifest,
      `/xdg/${path.basename(path.dirname(linux[browser]))}/NativeMessagingHosts/com.ainsep.browser.json`,
    );
  }
  assert.equal(plan({ browser: 'chromium' }).label, 'Chromium');
});

test('launchers record their manifest and name their socket for targets other than Chrome', () => {
  const chrome = plan({ profile: 'work' });
  assert.equal(
    chrome.script,
    `#!/bin/sh\n# ainsep-host-manifest: ${chrome.manifest}\nexec '${process.execPath}' '${entry}' native '${origin}' "$@" --profile 'work'\n`,
  );
  const testing = plan({ browser: 'chrome-for-testing' });
  assert.match(testing.script, /native 'chrome-extension:\/\/a{32}\/' "\$@" --browser chrome-for-testing\n$/);
  const firefox = installPlan({
    extensionId: 'ainsep-in-firefox@ainsep.local',
    entry,
    browser: 'firefox',
    home: '/home/user',
    platform: 'linux',
  });
  assert.equal(firefox.manifest, '/home/user/.mozilla/native-messaging-hosts/com.ainsep.firefox.json');
  // Firefox passes the manifest and add-on ID as $1 and $2, so its launcher keeps that contract.
  assert.match(
    firefox.script,
    /native-firefox 'ainsep-in-firefox@ainsep\.local' '[^']+com\.ainsep\.firefox\.json' "\$@"\n$/,
  );
});

test('--user-data-dir registers inside that Chromium profile and is refused for Firefox', () => {
  for (const browser of chromiumFamily) {
    const result = plan({ browser, userDataDir: '/tmp/cft profile/../cft-profile', profile: 'qa' });
    assert.equal(result.manifest, '/tmp/cft-profile/NativeMessagingHosts/com.ainsep.browser.qa.json');
  }
  assert.throws(() => plan({ userDataDir: 'relative/profile' }), /absolute --user-data-dir/);
  assert.throws(() => plan({ userDataDir: '' }), /absolute --user-data-dir/);
  assert.throws(() => plan({ userDataDir: null }), /absolute --user-data-dir/);
  assert.throws(() => plan({ userDataDir: '/tmp/a\nrm -rf ~' }), /control characters/);
  assert.throws(
    () => installPlan({ extensionId: 'x@y', entry, browser: 'firefox', userDataDir: '/tmp/p', platform: 'linux' }),
    /Firefox has no per-profile Native Messaging directory/,
  );
});

test('a second user data directory cannot take over a registered browser and alias', async (t) => {
  const home = await mkdtemp('/tmp/ainsep-targets-');
  const configHome = path.join(home, '.config');
  t.after(() => rm(home, { recursive: true, force: true }));
  const register = (userDataDir, profile = '') =>
    registerBrowser(
      installPlan({ extensionId, entry, home, configHome, browser: 'chrome-for-testing', userDataDir, profile }),
    );
  const first = path.join(home, 'first');
  await register(first);
  await register(first);
  await assert.rejects(register(path.join(home, 'second')), /already serves .*first.*Choose a different --profile/);
  await register(path.join(home, 'second'), 'second');
  const launchers = path.join(home, '.local/share/ainsep');
  assert.match(
    await readFile(path.join(launchers, 'chrome-for-testing-native-host'), 'utf8'),
    /first\/NativeMessagingHosts/,
  );
  assert.match(
    await readFile(path.join(launchers, 'chrome-for-testing-native-host-second'), 'utf8'),
    /second\/NativeMessagingHosts/,
  );

  // Launchers written before the manifest marker existed are replaced.
  const legacy = installPlan({ extensionId, entry, home, configHome, browser: 'chromium' });
  await mkdir(launchers, { recursive: true });
  await writeFile(legacy.launcher, "#!/bin/sh\nexec node ainsep.mjs native 'chrome-extension://old/'\n");
  await registerBrowser(legacy);
  assert.match(await readFile(legacy.launcher, 'utf8'), /bridge-\d+\/src\/companion\/ainsep\.mjs/);

  const blocked = installPlan({ extensionId, entry, home, configHome, browser: 'chromium', profile: 'blocked' });
  await mkdir(blocked.launcher, { recursive: true });
  await assert.rejects(registerBrowser(blocked), { code: 'EISDIR' });
});

test('the CLI installs, serves and refuses browser targets by name', () => {
  const run = (...args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
  const dryRun = run(
    'install',
    extensionId,
    '--browser',
    'chromium',
    '--user-data-dir',
    '/tmp/qa-profile',
    '--dry-run',
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const shown = JSON.parse(dryRun.stdout);
  assert.equal(shown.manifest, '/tmp/qa-profile/NativeMessagingHosts/com.ainsep.browser.json');
  assert.match(shown.launcher, /\/chromium-native-host$/);
  for (const [args, message] of [
    [['install', extensionId, '--browser', 'edge', '--dry-run'], /Choose chrome, chromium/],
    [
      ['install', 'x@y', '--browser', 'firefox', '--user-data-dir', '/tmp/p', '--dry-run'],
      /Firefox has no per-profile/,
    ],
    [['mcp', '--browser', 'edge'], /Choose chrome, chromium/],
    [['native', 'invalid', 'invalid'], /^Chrome did not identify the registered Ainsep extension\./],
    [['native', origin, 'different-caller'], /^Chrome did not identify the registered Ainsep extension\./],
    [['native', origin, origin, '--browser', 'firefox'], /chrome host cannot serve firefox/],
    [['native-firefox', 'x@y', '/m.json', '/m.json', 'x@y', '--browser', 'chromium'], /Unknown option '--browser'/],
    [
      ['native-firefox', 'invalid', '/m.json', '/m.json', 'invalid'],
      /^Firefox did not identify the registered Ainsep add-on and host manifest\./,
    ],
    [
      ['native-firefox', 'x@y', '/m.json', '/m.json', 'other@y'],
      /^Firefox did not identify the registered Ainsep add-on and host manifest\./,
    ],
    [
      ['native-firefox', 'x@y', 'm.json', 'm.json', 'x@y'],
      /^Firefox did not identify the registered Ainsep add-on and host manifest\./,
    ],
    [
      ['native-firefox', 'x@y', '/m.json', '/other.json', 'x@y'],
      /^Firefox did not identify the registered Ainsep add-on and host manifest\./,
    ],
    [['unknown'], /--user-data-dir <dir>/],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
});

test('the installer rejects invalid extension IDs before building a registration', () => {
  assert.throws(
    () => installPlan({ entry, platform: 'linux' }),
    { message: 'Pass the 32-character Ainsep extension ID from chrome://extensions.' },
    'Chrome requires a registered extension ID',
  );
  assert.throws(
    () => installPlan({ entry, browser: 'firefox', platform: 'linux' }),
    { message: 'Pass the Firefox add-on ID from about:debugging.' },
    'Firefox requires an add-on ID',
  );
  assert.throws(
    () => installPlan({ entry, extensionId, platform: 'win32' }),
    { message: 'The Ainsep installer currently supports macOS and Linux.' },
    'Native host installation requires a supported operating system',
  );
});

test('Chrome and Chrome for Testing companions with the same alias run side by side', async (t) => {
  const directory = await mkdtemp('/tmp/ainsep-targets-');
  const sockets = path.join(directory, 'sockets');
  const env = { ...process.env, AINSEP_SOCKET_DIR: sockets };
  const children = [];
  t.after(async () => {
    for (const { child } of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(({ closed }) => closed));
    await rm(directory, { recursive: true, force: true });
  });
  const launch = (command, args) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const run = { child, closed: once(child, 'close'), errors: '' };
    child.stderr.on('data', (chunk) => (run.errors += chunk));
    children.push(run);
    return run;
  };
  const replyFor = async (run, reply) => {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await delay(20)) {
      const message = reply();
      if (message) return message;
      if (run.child.exitCode !== null) break;
    }
    assert.fail(`The CLI did not respond. ${run.errors}`);
  };

  for (const browser of ['chrome', 'chrome-for-testing']) {
    const result = installPlan({
      extensionId,
      entry: browser === 'chrome' ? shim : entry,
      home: directory,
      configHome: path.join(directory, '.config'),
      browser,
      profile: 'qa',
    });
    await registerBrowser(result);
    const host = launch('/bin/sh', [result.launcher, origin]);
    let hello;
    readMessages(host.child.stdout, {
      native: true,
      onError: assert.fail,
      onMessage(message) {
        if (message.type === 'hello') {
          host.child.stdin.write(encodeMessage({ type: 'ready', version: message.version }, true));
          hello = message;
        } else if (message.type === 'call') {
          host.child.stdin.write(encodeMessage({ type: 'result', id: message.id, result: { browser } }, true));
        }
      },
    });
    await replyFor(host, () => hello);
    assert.equal((await stat(socketPath('qa', sockets, browser))).isSocket(), true);
  }

  const fromMcp = async (browser) => {
    const run = launch(process.execPath, [entry, 'mcp', '--browser', browser, '--profile', 'qa']);
    const replies = new Map();
    readMessages(run.child.stdout, { onError: assert.fail, onMessage: (message) => replies.set(message.id, message) });
    const rpc = async (id, method, params) => {
      run.child.stdin.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
      return (await replyFor(run, () => replies.get(id))).result;
    };
    await rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
    return (await rpc(2, 'tools/call', { name: 'browser_list_tabs' })).structuredContent;
  };
  assert.deepEqual(await fromMcp('chrome'), { browser: 'chrome' });
  assert.deepEqual(await fromMcp('chrome-for-testing'), { browser: 'chrome-for-testing' });
});

test('installing through the compatibility entry writes the canonical CLI path', async (t) => {
  const directory = await mkdtemp('/tmp/ainsep-shim-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const localHome = path.join(directory, 'isolated home');
  const profile = path.join(directory, 'browser profile');
  const preload = path.join(directory, 'local-home.mjs');
  await writeFile(
    preload,
    `import os from 'node:os';
     import { syncBuiltinESMExports } from 'node:module';
     os.homedir = () => ${JSON.stringify(localHome)};
     syncBuiltinESMExports();`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', preload, shim, 'install', extensionId, '--user-data-dir', profile],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const expected = installPlan({ extensionId, entry, userDataDir: profile, home: localHome });
  assert.match(await readFile(expected.launcher, 'utf8'), /bridge-\d+\/src\/companion\/ainsep\.mjs/);
  assert.deepEqual(JSON.parse(await readFile(expected.manifest, 'utf8')), expected.config);
  assert.equal(result.stdout.split('Registered AINSEP').length, 2);
});

test('the Firefox add-on ID agrees across the manifest, panel command and CLI default', async () => {
  const manifestUrl = new URL('../../../src/firefox/manifest.json', import.meta.url);
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
  assert.equal(manifest.browser_specific_settings.gecko.id, firefoxAddonId);
  const panel = await readFile(new URL('../../../src/firefox/panel.html', import.meta.url), 'utf8');
  assert.equal(panel.includes(`install ${firefoxAddonId} --browser firefox`), true);
  const dryRun = spawnSync(process.execPath, [entry, 'install', '--browser', 'firefox', '--dry-run'], {
    encoding: 'utf8',
  });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout).config.allowed_extensions, [firefoxAddonId]);
});
