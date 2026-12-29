import assert from 'node:assert/strict';
import { createRpc } from './rpc.mjs';
import { waitForSpawn } from './runtime.mjs';

export function toolContent(name, result) {
  if (result.isError) throw new Error(result.content?.[0]?.text ?? `${name} failed without an error message.`);
  return result.structuredContent;
}

function bindMcp(child, wire, { runtime, mcpTimeout }) {
  // Match the common 60-second MCP read timeout, refreshed only for opted-in calls.
  const rpc = createRpc((message) => child.stdin.write(wire.encodeMessage({ ...message, jsonrpc: '2.0' })), {
    signal: runtime.signal,
    timeout: mcpTimeout ?? 60_000,
  });
  child.stdin.on('error', (error) => rpc.close(error.message));
  child.on('exit', (code, signal) => rpc.close(`The MCP server exited (${signal ?? code}).`));
  const notifications = [];
  const progress = [];
  wire.readMessages(child.stdout, {
    onError: (error) => rpc.close(error.message),
    onMessage: ({ id, result, error, method, params }) => {
      if (method === 'notifications/message') notifications.push(params);
      else if (method === 'notifications/progress') {
        progress.push(params);
        rpc.progress(params?.progressToken);
      } else rpc.receive(id, { result, error: error?.message });
    },
  });
  return { send: rpc.send, notifications, progress };
}

export async function startMcp(session, { entry, target, profile, version, capabilities = {} }) {
  const { runtime, packageFiles, socketDir } = session;
  const args = [entry, 'mcp', '--browser', target];
  if (profile) args.push('--profile', profile);
  const child = runtime.launch(process.execPath, args, {
    ...session.childOptions,
    env: { ...(session.childOptions?.env ?? process.env), AINSEP_SOCKET_DIR: socketDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const { send, notifications, progress } = bindMcp(child, packageFiles.wire, session);
  await waitForSpawn(child, runtime.signal);
  const protocolVersion = '2025-11-25';
  const initialized = await send('initialize', {
    protocolVersion,
    capabilities,
    clientInfo: { name: 'AINSEP agent scenarios', version: '1' },
  });
  assert.equal(initialized.protocolVersion, protocolVersion, 'Unexpected MCP protocol version.');
  assert.equal(initialized.serverInfo.version, version, 'The packaged extension and MCP server versions differ.');
  child.stdin.write(packageFiles.wire.encodeMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  const { tools } = await send('tools/list', {});
  const callRaw = (name, args = {}, _meta) => send('tools/call', { name, arguments: args, _meta });
  return {
    tools,
    notifications,
    progress,
    logging: initialized.capabilities.logging,
    setLogLevel: (level) => send('logging/setLevel', { level }),
    callRaw,
    close: () => child.stdin.end(),
    call: async (name, args) => toolContent(name, await callRaw(name, args)),
  };
}
