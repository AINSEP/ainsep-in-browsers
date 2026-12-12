import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { initialState } from '../../e2e/real-ai/fixture.mjs';
import { runHarness } from '../../e2e/real-ai/harness.mjs';
import { checkToolTrace, toolNames } from '../../e2e/real-ai/policy.mjs';
import { startProxy } from '../../e2e/real-ai/proxy.mjs';
import { createRpc } from '../../e2e/scenarios/rpc.mjs';
import { createRuntime } from '../../e2e/scenarios/runtime.mjs';

const url = 'http://127.0.0.1:49100/open-and-click';
const relay = fileURLToPath(new URL('../../e2e/real-ai/relay.mjs', import.meta.url));

async function scratch(t) {
  const directory = await mkdtemp('/tmp/ainsep-unit-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function proxyFixture(t) {
  const directory = await scratch(t);
  const socket = join(directory, 'proxy.sock');
  const controller = new AbortController();
  const runtime = createRuntime(controller.signal, () => {});
  const violations = [];
  const calls = [];
  const forwarded = [];
  const tabId = 12;
  let opens = 0;
  const results = [
    { tabId, opened: true, shared: true, url },
    { frames: [{ frameId: 0, text: 'Fixture nonce: 0123456789abcdef0123456789abcdef' }] },
    { dispatched: true, verified: true },
    { dispatched: true },
  ];
  await startProxy(socket, {
    url,
    runtime,
    calls,
    wire: { readMessages, encodeMessage },
    redactName: String,
    browser: {
      allowOpen: () => opens++,
      agentPage: async () => ({ evaluate: async () => initialState }),
    },
    mcp: {
      tools: [...toolNames, 'browser_evaluate'].map((name) => ({ name, description: name })),
      callRaw: async (name, args) => {
        forwarded.push({ name, args });
        return { structuredContent: results[toolNames.indexOf(name)] };
      },
    },
    violate: (message) => {
      violations.push(message);
      controller.abort(new Error(message));
    },
    fail: (error) => controller.abort(error),
  });
  t.after(() => runtime.close());
  const child = runtime.launch(process.execPath, [relay, socket], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
  const rpc = createRpc((message) => child.stdin.write(encodeMessage({ jsonrpc: '2.0', ...message })), {
    signal: controller.signal,
    timeout: 5000,
  });
  readMessages(child.stdout, {
    onMessage: ({ id, result, error }) => rpc.receive(id, { result, error: error?.message }),
    onError: (error) => controller.abort(error),
  });
  const reply = await rpc.send('initialize', { protocolVersion: '2025-11-25' });
  assert.equal(reply.protocolVersion, '2025-11-25');
  const cancel = (requestId) =>
    child.stdin.write(
      encodeMessage({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId },
      }),
    );
  return { calls, forwarded, opens: () => opens, send: rpc.send, cancel, violations, tabId };
}

test('the stdio relay serves a narrowed MCP inventory and forwards only the expected sequence', async (t) => {
  const { calls, forwarded, opens, send, cancel, violations, tabId } = await proxyFixture(t);
  const inventory = await send('tools/list');
  assert.deepEqual(
    inventory.tools.map(({ name }) => name),
    toolNames,
  );
  const args = [
    { url },
    { tabId, includeText: true },
    { tabId, selector: '#note', text: '0123456789abcdef0123456789abcdef' },
    { tabId, selector: '#apply', gesture: 'click' },
  ];
  for (const [index, name] of toolNames.entries()) {
    await send('tools/call', { name, arguments: args[index] });
    // Initialize and list consumed the first two RPC IDs.
    cancel(index + 3);
  }
  assert.deepEqual(
    forwarded,
    toolNames.map((name, index) => ({ name, args: args[index] })),
  );
  assert.equal(opens(), 1);
  assert.equal(checkToolTrace(calls), true);
  assert.deepEqual(violations, []);
  await assert.rejects(
    send('tools/call', { name: 'browser_open', arguments: { url } }),
    /outside the fixture tool policy/u,
  );
  assert.equal(forwarded.length, 4);
  assert.deepEqual(calls.at(-1), { name: 'browser_open', outcome: 'denied' });
});

test('a prohibited URL aborts the run without reaching the companion', async (t) => {
  const { calls, forwarded, opens, send, violations } = await proxyFixture(t);
  await assert.rejects(
    send('tools/call', {
      name: 'browser_open',
      arguments: { url: 'http://127.0.0.1:49101/open-and-click' },
    }),
    /outside the fixture tool policy/u,
  );
  assert.deepEqual(forwarded, []);
  assert.equal(opens(), 0);
  assert.deepEqual(calls, [{ name: 'browser_open', outcome: 'denied' }]);
  assert.equal(violations.length, 1);
});

test('a failed OpenCode version check releases the lock and removes the run root before returning', async (t) => {
  const directory = await scratch(t);
  const lock = join(directory, 'lock');
  const opencode = join(directory, 'opencode');
  const receipt = join(directory, 'receipt.json');
  const releaseLog = join(directory, 'released');
  const key = 'fixture-test-key';
  await writeFile(
    lock,
    `#!${process.execPath}
    const fs = require('node:fs');
    if (process.env.SUBQ_API_KEY || !process.cwd().endsWith('/work')) process.exit(2);
    process.stdin.on('end', () => fs.writeFileSync(${JSON.stringify(releaseLog)}, process.cwd()));
    process.stdin.resume();
    process.stdout.write('LOCKED\\n');
  `,
    { mode: 0o700 },
  );
  await writeFile(
    opencode,
    `#!/bin/sh
    test "$1" = "--version" && test -z "$SUBQ_API_KEY" || exit 2
    printf '0.0.0\\n'
  `,
    { mode: 0o700 },
  );
  const result = await runHarness({ lock, opencode, receipt }, key);
  assert.equal(result.status, 'FAILED_ASSERTION');
  assert.match(result.error, /Use OpenCode/u);
  assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), result);
  assert.equal((await readFile(receipt, 'utf8')).includes(key), false);
  const work = await readFile(releaseLog, 'utf8');
  await assert.rejects(readFile(join(work, '..', 'opencode-config', 'opencode.json')), { code: 'ENOENT' });
});
