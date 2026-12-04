import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../../../scripts/lint-firefox.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const xpi = join(root, 'dist/release/ainsep-in-browsers-1.2.3-firefox.xpi');
const webExt = join(root, 'node_modules/.bin/web-ext');
const temporary = join(root, '.lint-fixture');

function lintPorts(results) {
  const events = [];
  const io = {
    process: { env: { NO_UPDATE_NOTIFIER: 'original', TESTING: '1' } },
    readFile: async (file, encoding) => {
      assert.deepEqual([file, encoding], [join(root, 'package.json'), 'utf8'], 'the version comes from package.json');
      return '{"version":"1.2.3"}';
    },
    tmpdir: () => root,
    mkdtemp: async (prefix) => {
      assert.equal(prefix, join(root, 'ainsep-web-ext-lint-'), 'the temporary directory prefix remains stable');
      events.push(['mkdtemp']);
      return temporary;
    },
    spawnSync(command, args, options) {
      assert.deepEqual(
        options,
        { cwd: root, stdio: 'inherit', env: { NO_UPDATE_NOTIFIER: '1', TESTING: '1' } },
        'child processes inherit output and run with update checks disabled',
      );
      events.push([command, ...args]);
      return results.shift();
    },
    rm: async (source, options) => events.push(['rm', source, options]),
  };
  return { events, io };
}

test('Firefox lint extracts the versioned XPI, propagates status and removes staging', async () => {
  const { events, io } = lintPorts([{ status: 0 }, { status: 12 }]);
  await main([], io);
  assert.deepEqual(
    events,
    [
      ['mkdtemp'],
      ['unzip', '-q', xpi, '-d', temporary],
      [webExt, 'lint', '--source-dir', temporary, '--no-input', '--self-hosted'],
      ['rm', temporary, { recursive: true, force: true }],
    ],
    'it extracts then lints the release package before removing staging',
  );
  assert.equal(io.process.exitCode, 12, 'web-ext status is preserved');
});

test('Firefox lint accepts a staged directory and uses status 1 for an interrupted process', async () => {
  const { events, io } = lintPorts([{ status: null, signal: 'SIGTERM' }]);
  await main([join(root, 'dist', '..', 'staged')], io);
  assert.deepEqual(
    events,
    [[webExt, 'lint', '--source-dir', join(root, 'staged'), '--no-input', '--self-hosted']],
    'it lints the supplied directory in place',
  );
  assert.equal(io.process.exitCode, 1, 'a missing child status maps to a failing exit code');
});

test('Firefox lint cleans up an unavailable archive and propagates spawn errors', async () => {
  const missing = lintPorts([{ status: 9 }]);
  await assert.rejects(
    main([], missing.io),
    { message: `Build ${xpi} with npm run build first.` },
    'missing archive error',
  );
  assert.deepEqual(
    missing.events,
    [['mkdtemp'], ['unzip', '-q', xpi, '-d', temporary], ['rm', temporary, { recursive: true, force: true }]],
    'failed extraction removes staging without running web-ext',
  );

  const error = new Error('spawn failed');
  const broken = lintPorts([{ error }]);
  await assert.rejects(
    main(['staged'], broken.io),
    (cause) => cause === error,
    'the original spawn error is preserved',
  );
  assert.equal(broken.events.length, 1, 'the staged source is left in place after a spawn error');
});
