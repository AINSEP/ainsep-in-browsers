import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const optIn = (env) => env.npm_lifecycle_event === 'test:real-ai' && env.AINSEP_REAL_AI === '1';

export function readOptions(env, args) {
  if (!env.SUBQ_API_KEY?.trim()) throw new Error('Set SUBQ_API_KEY before running the real AI fixture.');
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { receipt: { type: 'string' } },
  });
  if (positionals.length !== 1) throw new Error('Pass one portable release ZIP after npm run test:real-ai --.');
  const { AINSEP_CHROME: chrome, AINSEP_REAL_AI_LOCK_CMD: lock, AINSEP_REAL_AI_OPENCODE: opencode } = env;
  if (![chrome, lock, opencode].every((path) => path && isAbsolute(path))) {
    throw new Error('Set absolute paths in AINSEP_CHROME, AINSEP_REAL_AI_LOCK_CMD and AINSEP_REAL_AI_OPENCODE.');
  }
  return {
    chrome,
    lock,
    opencode,
    archive: resolve(positionals[0]),
    receipt: values.receipt && resolve(values.receipt),
  };
}

export function childEnvironments(root, { nodeDirectory, key }) {
  // The native launcher uses /usr/bin/env node. Keep the search path independent of the caller.
  const base = {
    PATH: `${nodeDirectory}:/usr/bin:/bin`,
    LANG: 'C',
    TMPDIR: join(root, 'fixture'),
    XDG_CONFIG_HOME: join(root, 'opencode-config'),
    XDG_DATA_HOME: join(root, 'opencode-data'),
    XDG_CACHE_HOME: join(root, 'opencode-cache'),
    XDG_STATE_HOME: join(root, 'opencode-data'),
    XDG_RUNTIME_DIR: join(root, 'fixture'),
  };
  const openCodeBase = {
    ...base,
    OPENCODE_CONFIG: join(root, 'opencode-config', 'opencode.json'),
    GIT_CONFIG_GLOBAL: join(root, 'opencode-config', 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: root,
    // OpenCode 1.x also searches ~/.opencode outside its XDG config directory.
    OPENCODE_TEST_HOME: join(root, 'opencode-config'),
    OPENCODE_TEST_MANAGED_CONFIG_DIR: join(root, 'opencode-config', 'managed'),
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
    BUN_INSTALL_CACHE_DIR: join(root, 'opencode-cache'),
    // The local plugin uses only built-ins. Scope the CLI's npm probe and keep it offline.
    npm_config_offline: 'true',
    npm_config_cache: join(root, 'opencode-cache'),
    npm_config_userconfig: join(root, 'opencode-config', 'user.npmrc'),
    npm_config_globalconfig: join(root, 'opencode-config', 'global.npmrc'),
  };
  return { base, openCodeBase, opencode: { ...openCodeBase, SUBQ_API_KEY: key } };
}

export const status = {
  passed: 'PASSED',
  assertion: 'FAILED_ASSERTION',
  policy: 'ABORTED_POLICY_VIOLATION',
  rate: 'ABORTED_RATE_LIMITED',
  empty: 'ABORTED_EMPTY_RESPONSE',
};

export function classify({ failure, provider }) {
  if (failure === status.policy || provider === status.policy) return status.policy;
  if (provider === status.rate || provider === status.empty) return provider;
  if (failure || provider) return status.assertion;
  return status.passed;
}

export function redact(value, key) {
  const text = key ? String(value).replaceAll(key, '[redacted]') : String(value);
  // Match header spellings in either serialized objects or plain diagnostic lines.
  return text
    .replace(/((?:authorization|x-api-key)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,}]+)/giu, '$1[redacted]')
    .replace(/\bbearer\s+[^\s"',;}]+/giu, 'Bearer [redacted]');
}
