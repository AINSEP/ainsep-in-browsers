import assert from 'node:assert/strict';
import { createRpc } from './rpc.mjs';
import { waitForSpawn } from './runtime.mjs';

export function toolContent(name, result) {
  if (result.isError) throw new Error(result.content?.[0]?.text ?? `${name} failed without an error message.`);
  return result.structuredContent;
}

function bindMcp(child, wire, { runtime, mcpTimeout }) {
  // A missing MCP reply should fail before the scenario deadline.
  const rpc = createRpc((message) => child.stdin.write(wire.encodeMessage({ ...message, jsonrpc: '2.0' })), {
    signal: runtime.signal,
    timeout: mcpTimeout ?? 45_000,
  });
  child.stdin.on('error', (error) => rpc.close(error.message));
  child.on('exit', (code, signal) => rpc.close(`The MCP server exited (${signal ?? code}).`));
  wire.readMessages(child.stdout, {
    onError: (error) => rpc.close(error.message),
    onMessage: ({ id, result, error }) => rpc.receive(id, { result, error: error?.message }),
  });
  return rpc.send;
}

export async function startMcp(session, { entry, target, profile, version }) {
  const { runtime, packageFiles, socketDir } = session;
  const args = [entry, 'mcp', '--browser', target];
  if (profile) args.push('--profile', profile);
  const child = runtime.launch(process.execPath, args, {
    ...session.childOptions,
    env: { ...(session.childOptions?.env ?? process.env), AINSEP_SOCKET_DIR: socketDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const send = bindMcp(child, packageFiles.wire, session);
  await waitForSpawn(child, runtime.signal);
  const protocolVersion = '2025-11-25';
  const initialized = await send('initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'AINSEP agent scenarios', version: '1' },
  });
  assert.equal(initialized.protocolVersion, protocolVersion, 'Unexpected MCP protocol version.');
  assert.equal(initialized.serverInfo.version, version, 'The packaged extension and MCP server versions differ.');
  child.stdin.write(packageFiles.wire.encodeMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  const { tools } = await send('tools/list', {});
  const callRaw = (name, args = {}) => send('tools/call', { name, arguments: args });
  return {
    tools,
    callRaw,
    close: () => child.stdin.end(),
    call: async (name, args) => toolContent(name, await callRaw(name, args)),
  };
}
