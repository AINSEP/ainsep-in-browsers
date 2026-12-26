import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createKeychain } from '../../../src/companion/keychain.mjs';

const exit = (code) => Object.assign(new Error('security failed'), { code });

// A stand-in for security(1), so no test can reach a real Keychain.
function fakeSecurity({ items = new Map(), override } = {}) {
  const calls = [];
  const interpret = (input) => {
    const [, id, encoded] = input.match(/-a (\S+) -w (\S+)\n$/);
    items.set(id, encoded);
  };
  const run = (args, input) => {
    if (args[0] === '-i') return void interpret(input);
    const id = args[4];
    if (!items.has(id)) return { error: exit(44) };
    if (args[0] === 'delete-generic-password') return void items.delete(id);
    return { stdout: `${items.get(id)}\n` };
  };
  // execFile passes four arguments. The last two share a rest parameter to stay within the parameter limit.
  const execute = (path, args, ...[options, done]) => {
    let onError;
    return {
      stdin: {
        on: (_event, listener) => (onError = listener),
        end(input) {
          calls.push({ path, args, input, options });
          onError(new Error('closed pipe'));
          const result = override?.(args) ?? run(args, input) ?? {};
          done(result.error ?? null, result.stdout);
        },
      },
    };
  };
  return { calls, items, execute };
}

function setup(options) {
  const security = fakeSecurity(options);
  const keychain = createKeychain({ platform: 'darwin', execute: security.execute });
  const send = (op, key, value) => keychain.handle({ type: 'secret', id: '7', op, key, value });
  return { ...security, keychain, send };
}

const reply = (fields) => ({ type: 'secret-result', id: '7', ...fields });

test('a key is stored through stdin and never appears in a process argument', async () => {
  const { send, calls, items } = setup();
  assert.deepEqual(await send('set', 'entry-1', 'sample-secret'), reply({ ok: true }));
  const encoded = Buffer.from('sample-secret').toString('base64');
  assert.equal(items.get('entry-1'), encoded);
  for (const { path, args } of calls) {
    assert.equal(path, '/usr/bin/security');
    assert.doesNotMatch(args.join(' '), new RegExp(`sample-secret|${encoded}`));
  }
  assert.equal(calls[0].input, `add-generic-password -U -s ainsep-model-keys -a entry-1 -w ${encoded}\n`);
  assert.deepEqual(await send('get', 'entry-1'), reply({ ok: true, value: 'sample-secret' }));
  assert.deepEqual(await send('delete', 'entry-1'), reply({ ok: true }));
  assert.equal(items.size, 0);
});

test('a missing item reads as no value and deletes without an error', async () => {
  const { send } = setup();
  assert.deepEqual(await send('get', 'entry-1'), reply({ ok: true }));
  assert.deepEqual(await send('delete', 'entry-1'), reply({ ok: true }));
});

test('a failed security command reports no details', async () => {
  const { send } = setup({ override: () => ({ error: exit(1) }) });
  for (const op of ['get', 'set', 'delete']) {
    assert.deepEqual(await send(op, 'entry-1', 'sample-secret'), reply({ ok: false }));
  }
});

test('a write that does not read back fails', async () => {
  const { send } = setup({ override: (args) => (args[0] === '-i' ? {} : undefined) });
  assert.deepEqual(await send('set', 'entry-1', 'sample-secret'), reply({ ok: false }));
});

test('unsafe names, values and operations never reach security', async () => {
  const { send, calls } = setup();
  for (const [op, key, value] of [
    ['set', 'entry one', 'sample'],
    ['set', undefined, 'sample'],
    ['set', 'entry-1', 'two words'],
    ['set', 'entry-1', 'x'.repeat(2049)],
    ['list', 'entry-1'],
  ]) {
    assert.deepEqual(await send(op, key, value), reply({ ok: false }));
  }
  assert.deepEqual(calls, []);
});

test('a delete waits for a write that is still in progress', async () => {
  const started = [];
  let finishWrite;
  const execute = (_path, args, ...[, done]) => ({
    stdin: {
      on() {},
      end() {
        started.push(args[0]);
        if (args[0] === '-i') finishWrite = () => done(null, '');
        else done(exit(44));
      },
    },
  });
  const keychain = createKeychain({ platform: 'darwin', execute });
  const written = keychain.handle({ id: '1', op: 'set', key: 'entry-1', value: 'sample-secret' });
  const deleted = keychain.handle({ id: '2', op: 'delete', key: 'entry-1' });
  await setImmediate();
  assert.deepEqual(started, ['-i']);
  finishWrite();
  await Promise.all([written, deleted]);
  assert.deepEqual(started, ['-i', 'find-generic-password', 'delete-generic-password']);
});

test('only macOS offers key storage', async () => {
  const keychain = createKeychain({ platform: 'linux' });
  assert.equal(keychain.available, false);
  assert.deepEqual(await keychain.handle({ id: '7', op: 'get', key: 'entry-1' }), reply({ ok: false }));
  assert.equal(createKeychain().available, process.platform === 'darwin');
});
