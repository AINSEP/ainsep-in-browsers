import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { startMcp } from '../scenarios/mcp.mjs';
import { unpackPortable } from '../scenarios/package.mjs';
import { createRuntime } from '../scenarios/runtime.mjs';
import { connectBrowser } from '../scenarios/session.mjs';
import { browserContainment } from './browser.mjs';
import { agent, auditPath, callTimeout, model, modelKey, openCodeConfig, providerId } from './config.mjs';
import { completedState, readFixture, startRealFixture } from './fixture.mjs';
import { childEnvironments, classify, redact, status } from './options.mjs';
import { checkToolTrace } from './policy.mjs';
import { holdLock, runOpenCode, verifyOpenCode } from './processes.mjs';
import { startProxy } from './proxy.mjs';

const runFile = promisify(execFile);
// The lock, browser startup, and all provider turns share one deadline.
const runTimeout = 180_000;
const directories = ['fixture', 'work', 'opencode-config', 'opencode-data', 'opencode-cache', 'receipts'];
const localModules = ['config', 'options', 'policy', 'provider-guard', 'provider-plugin', 'relay'];

async function setup(root, { socket, node }) {
  await Promise.all(directories.map((name) => mkdir(join(root, name), { mode: 0o700 })));
  const config = join(root, 'opencode-config');
  await Promise.all(
    localModules.map((name) => copyFile(new URL(`./${name}.mjs`, import.meta.url), join(config, `${name}.mjs`))),
  );
  await writeFile(join(config, 'opencode.json'), JSON.stringify(openCodeConfig(root, { socket, node })));
  await writeFile(auditPath(root), '', { mode: 0o600 });
}

async function testingExecutable(path) {
  const executable = await realpath(path);
  const mac = process.platform === 'darwin' && basename(executable) === 'Google Chrome for Testing';
  const linux = process.platform === 'linux' && basename(executable) === 'chrome';
  if (!mac && !linux) throw new Error('AINSEP_CHROME must point to Chrome for Testing.');
  return executable;
}

async function connectFixture(options, { root, childOptions, runtime, fail, violate }) {
  const { signal } = runtime;
  const fixture = await startRealFixture(runtime);
  const browser = browserContainment({ url: fixture.url, runtime, violate, fail });
  const packageFiles = await unpackPortable(options.archive, join(root, 'package'), { ...childOptions, signal });
  const { manifest, views, context } = await connectBrowser({
    browser: 'chrome',
    dpr: 1,
    scenario: { withoutPanel: true },
    scratch: root,
    packageFiles,
    runtime,
    childOptions,
    socketDir: join(root, 'ipc'),
    discardNativeLog: true,
    chromeExecutable: await testingExecutable(options.chrome),
    chromeSelectionOptions: { runFile: (exe, args) => runFile(exe, args, { ...childOptions, signal }) },
    extraChromeArgs: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-breakpad'],
    onBrowserEvent: browser.onEvent,
    mcpTimeout: callTimeout,
  });
  await browser.arm(views.browserCommand);
  const mcp = await startMcp(context, { ...views, version: manifest.version });
  await runtime.waitFor(async () => {
    const { browsers } = await mcp.call('list_connected_browsers');
    return browsers.some(({ browser, profile }) => browser === views.target && profile === '');
  }, 'the packaged companion connection');
  return { fixture, browser, mcp, wire: packageFiles.wire };
}

const prompt = (url) => `Use only the ainsep tools in this order, once each. Open ${url} and use its returned tabId.
Take a snapshot with includeText true and read the fixture nonce in the visible text. Use browser_type with
selector #note to type only that nonce, then browser_click with selector #apply and gesture click.
Wait for each tool result before making the next call. Then finish with a brief acknowledgment.`;

async function runFixture(options, context, { root, socket, opencode }) {
  const { runtime, childOptions, calls } = context;
  const { fixture, browser, mcp, wire } = await connectFixture(options, { ...context, root });
  await startProxy(socket, { ...context, wire, mcp, browser, url: fixture.url });
  const args = ['run', '--format', 'json', '--agent', agent, '--model', modelKey, prompt(fixture.url)];
  const code = await runOpenCode(options.opencode, { args, runtime, childOptions: { ...childOptions, env: opencode } });
  if (code !== 0) throw new Error('OpenCode exited unsuccessfully.');
  assert.ok(checkToolTrace(calls), 'The MCP proxy did not record four successful fixture calls.');
  assert.deepEqual(await readFixture(await browser.agentPage()), completedState(fixture.nonce));
  runtime.signal.throwIfAborted();
}

async function readAudit(root) {
  if (!root) return [];
  const text = await readFile(auditPath(root), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function lifetime(key) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(runTimeout)]);
  const safe = (text) => redact(text, key);
  const fail = (error) => controller.abort(new Error(safe(error.message)));
  const violate = (message) => controller.abort(Object.assign(new Error(message), { status: status.policy }));
  const interrupt = () => fail(new Error('Interrupted.'));
  const runtime = createRuntime(signal, () => {});
  for (const event of ['SIGINT', 'SIGTERM']) process.on(event, interrupt);
  return {
    runtime,
    safe,
    fail,
    violate,
    close: () => {
      for (const event of ['SIGINT', 'SIGTERM']) process.off(event, interrupt);
    },
  };
}

async function finishReceipt(receipt, runtime, root) {
  const cleanup = await runtime.close();
  const audit = await readAudit(root).catch(() => [
    { status: status.assertion, message: 'Could not read the provider audit.' },
  ]);
  const provider = audit.findLast((entry) => entry.status);
  receipt.providerReportedModels = [...new Set(audit.flatMap((entry) => entry.models ?? []))];
  const problems = [...cleanup, provider?.message].filter(Boolean);
  for (const name of audit.flatMap((entry) => entry.deniedTools ?? [])) {
    receipt.toolCalls.push({ name: name.slice(0, 100), outcome: 'denied' });
  }
  if (receipt.providerReportedModels.some((id) => id !== model)) problems.push('Provider model ID did not match.');
  if (!receipt.providerReportedModels.length && !receipt.error) problems.push('No provider-reported model ID.');
  if (problems.length) receipt.error = [receipt.error, ...problems].filter(Boolean).join(' ');
  const { status: interruptedStatus, message: interruptedMessage } = runtime.signal.reason ?? {};
  receipt.status = classify({
    failure: interruptedStatus ?? receipt.error ?? interruptedMessage,
    provider: provider?.status,
  });
}

function reportCleanup(receipt, safe, messages) {
  if (!messages.length) return;
  if (!receipt.status || receipt.status === status.passed) receipt.status = status.assertion;
  receipt.error = safe([receipt.error, ...messages].filter(Boolean).join(' '));
}

async function saveResult(receipt, safe, destination) {
  if (!destination) return;
  const json = JSON.stringify(receipt, (_field, value) => (typeof value === 'string' ? safe(value) : value), 2);
  await writeFile(destination, json + '\n', { flag: 'wx', mode: 0o600 }).catch((error) => {
    reportCleanup(receipt, safe, [error.message]);
  });
}

async function cleanRun(receipt, { runtime, safe }, { root, lockCleanup }) {
  try {
    await finishReceipt(receipt, runtime, root);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    reportCleanup(receipt, safe, [error.message]);
  } finally {
    for (const stop of lockCleanup) {
      const errors = await stop().catch((error) => [error.message]);
      reportCleanup(receipt, safe, errors);
    }
  }
}

export async function runHarness(options, key) {
  const lifecycle = lifetime(key);
  const { runtime, safe, fail } = lifecycle;
  const receipt = { requestedProvider: providerId, requestedModel: model, toolCalls: [] };
  const lockCleanup = [];
  let root;
  try {
    // A short path leaves room for the native and proxy Unix-domain socket names on macOS.
    root = await realpath(await mkdtemp('/tmp/ainsep-ai-'));
    const node = process.execPath;
    const socket = join(root, 'proxy.sock');
    const { base, openCodeBase, opencode } = childEnvironments(root, { nodeDirectory: dirname(node), key });
    const childOptions = { cwd: join(root, 'work'), env: base };
    await setup(root, { model: options.model, socket, node });
    await holdLock(options.lock, {
      signal: runtime.signal,
      childOptions,
      fail,
      defer: (stop) => lockCleanup.push(stop),
    });
    await verifyOpenCode(options.opencode, { runtime, childOptions: { ...childOptions, env: openCodeBase } });
    const context = {
      ...lifecycle,
      childOptions,
      calls: receipt.toolCalls,
      redactName: (name) => safe(name).slice(0, 100),
    };
    await runFixture(options, context, { root, socket, opencode });
  } catch (error) {
    receipt.error = safe(runtime.signal.reason?.message ?? error.message);
  } finally {
    try {
      await cleanRun(receipt, lifecycle, { root, lockCleanup });
      await saveResult(receipt, safe, options.receipt);
    } finally {
      lifecycle.close();
    }
  }
  return receipt;
}
