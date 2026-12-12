import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  agent,
  callTimeout,
  model,
  modelKey,
  openCodeConfig,
  outputTokens,
  providerId,
  turns,
} from '../../e2e/real-ai/config.mjs';
import { childEnvironments, classify, optIn, readOptions, redact, status } from '../../e2e/real-ai/options.mjs';

const root = '/tmp/real-ai-unit';
const fakeKey = 'fixture-only-credential';
const entry = fileURLToPath(new URL('../../e2e/real-ai/run.mjs', import.meta.url));
const enabled = { npm_lifecycle_event: 'test:real-ai', AINSEP_REAL_AI: '1' };

test('the real AI command exits quietly unless both gates match', () => {
  for (const env of [
    {},
    { AINSEP_REAL_AI: '1' },
    { ...enabled, AINSEP_REAL_AI: 'true' },
    { ...enabled, npm_lifecycle_event: 'test' },
  ]) {
    assert.equal(optIn(env), false);
    assert.equal(execFileSync(process.execPath, [entry, '--unknown-argument'], { env, encoding: 'utf8' }), '');
  }
  assert.equal(optIn(enabled), true);
});

test('the opted-in command checks the key before parsing arguments or launching anything', () => {
  const {
    status: code,
    stdout,
    stderr,
  } = spawnSync(process.execPath, [entry, '--unknown-argument'], {
    env: { ...enabled, SUBQ_API_KEY: '   ' },
    encoding: 'utf8',
  });
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /^FAILED_ASSERTION Set SUBQ_API_KEY/u);
});

test('the manual command accepts one archive and an optional receipt path', () => {
  const env = {
    SUBQ_API_KEY: fakeKey,
    AINSEP_CHROME: '/tmp/chrome',
    AINSEP_REAL_AI_LOCK_CMD: '/tmp/lock',
    AINSEP_REAL_AI_OPENCODE: '/tmp/opencode',
  };
  assert.throws(() => readOptions(env, []), /portable release ZIP/u);
  assert.throws(() => readOptions({ ...env, AINSEP_REAL_AI_LOCK_CMD: './lock' }, ['portable.zip']), /absolute paths/u);
  const options = readOptions(env, ['portable.zip', '--receipt', 'receipt.json']);
  assert.equal(options.lock, env.AINSEP_REAL_AI_LOCK_CMD);
  assert.equal(options.opencode, env.AINSEP_REAL_AI_OPENCODE);
  assert.equal(options.chrome, env.AINSEP_CHROME);
  assert.ok(isAbsolute(options.archive));
  assert.ok(isAbsolute(options.receipt));
  assert.equal(readOptions(env, ['portable.zip']).receipt, undefined);
  assert.equal(Object.values(options).includes(fakeKey), false);
});

test('child environment is allowlisted, and only OpenCode receives the SubQ key', () => {
  const { base, openCodeBase, opencode } = childEnvironments(root, {
    nodeDirectory: dirname(process.execPath),
    key: fakeKey,
  });
  assert.deepEqual(Object.keys(base).sort(), [
    'LANG',
    'PATH',
    'TMPDIR',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_RUNTIME_DIR',
    'XDG_STATE_HOME',
  ]);
  for (const name of ['HOME', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'GITHUB_TOKEN']) {
    assert.equal(Object.hasOwn(opencode, name), false);
  }
  assert.equal(Object.hasOwn(base, 'SUBQ_API_KEY'), false);
  assert.equal(Object.hasOwn(openCodeBase, 'SUBQ_API_KEY'), false);
  assert.equal(opencode.SUBQ_API_KEY, fakeKey);
  assert.deepEqual(base, {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: 'C',
    TMPDIR: join(root, 'fixture'),
    XDG_CONFIG_HOME: join(root, 'opencode-config'),
    XDG_DATA_HOME: join(root, 'opencode-data'),
    XDG_CACHE_HOME: join(root, 'opencode-cache'),
    XDG_STATE_HOME: join(root, 'opencode-data'),
    XDG_RUNTIME_DIR: join(root, 'fixture'),
  });
  assert.equal(opencode.OPENCODE_CONFIG, join(root, 'opencode-config', 'opencode.json'));
});

test('redaction removes literal keys and credentials in diagnostics and serialized headers', () => {
  const input = `plain ${fakeKey}\nAuthorization: Basic localSecret\nx-API-key=anotherSecret\n{"authorization": "Bearer jsonSecret"}\nrequest Bearer otherSecret done`;
  const output = redact(input, fakeKey);
  assert.equal(
    output,
    'plain [redacted]\nAuthorization: [redacted]\nx-API-key=[redacted]\n{"authorization": [redacted]}\nrequest Bearer [redacted] done',
  );
  assert.equal(redact('safe diagnostic'), 'safe diagnostic');
});

test('run status gives policy violations priority and retains provider abort categories', () => {
  assert.equal(classify({}), 'PASSED');
  assert.equal(classify({ failure: 'Chrome did not change the field' }), 'FAILED_ASSERTION');
  assert.equal(classify({ provider: status.assertion }), 'FAILED_ASSERTION');
  assert.equal(classify({ provider: status.rate, failure: 'OpenCode exited unsuccessfully' }), 'ABORTED_RATE_LIMITED');
  assert.equal(classify({ provider: status.empty }), 'ABORTED_EMPTY_RESPONSE');
  assert.equal(classify({ provider: status.policy }), 'ABORTED_POLICY_VIOLATION');
  assert.equal(classify({ failure: status.policy, provider: status.rate }), 'ABORTED_POLICY_VIOLATION');
});

test('OpenCode configuration contains a single model, local MCP relay and exact tool permissions', () => {
  const socket = join(root, 'proxy.sock');
  const config = openCodeConfig(root, { node: process.execPath, socket });
  assert.equal(config.model, modelKey);
  assert.equal(config.small_model, modelKey);
  assert.deepEqual(config.enabled_providers, ['subq']);
  assert.deepEqual(Object.keys(config.provider), ['subq']);
  assert.deepEqual(config.provider[providerId].whitelist, [model]);
  assert.deepEqual(Object.keys(config.provider[providerId].models), [model]);
  assert.equal(config.provider[providerId].models[model].limit.output, outputTokens);
  assert.equal(config.provider[providerId].options.baseURL, 'http://127.0.0.1:1');
  assert.equal(config.agent[agent].model, modelKey);
  assert.equal(config.agent[agent].steps, turns);
  assert.equal(config.agent.title.disable, true);
  assert.equal(config.agent.summary.disable, true);
  assert.deepEqual(config.agent[agent].permission, config.permission);
  assert.deepEqual(config.permission, {
    '*': 'deny',
    ainsep_browser_open: 'allow',
    ainsep_browser_snapshot: 'allow',
    ainsep_browser_type: 'allow',
    ainsep_browser_click: 'allow',
  });
  assert.deepEqual(config.mcp, {
    ainsep: {
      type: 'local',
      command: [process.execPath, join(root, 'opencode-config', 'relay.mjs'), socket],
      environment: { SUBQ_API_KEY: '' },
      timeout: callTimeout,
      enabled: true,
    },
  });
  assert.equal(config.compaction.auto, false);
  assert.equal(JSON.stringify(config).includes(fakeKey), false);
});
