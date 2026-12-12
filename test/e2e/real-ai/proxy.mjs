import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { toolContent } from '../scenarios/mcp.mjs';
import { callTimeout } from './config.mjs';
import { initialState, readFixture } from './fixture.mjs';
import { acceptsCall, fixtureTools } from './policy.mjs';

async function runTool(params, context, state) {
  const { mcp, browser, url } = context;
  const { name, arguments: args } = params;
  if (name === 'browser_open') browser.allowOpen();
  const raw = await mcp.callRaw(name, args);
  const result = toolContent(name, raw);
  if (name === 'browser_open') {
    assert.ok(result.opened && result.shared && result.url === url, 'Companion did not open and share the fixture.');
    assert.ok(Number.isSafeInteger(result.tabId) && result.tabId > 0, 'Companion returned no tab ID.');
    assert.deepEqual(await readFixture(await browser.agentPage()), initialState);
    state.tab = result.tabId;
  }
  if (name === 'browser_click') assert.equal(result.dispatched, true, 'The companion did not dispatch the click.');
  return raw;
}

function callTool(request, context, { state, send }) {
  const { calls, url, violate, fail, runtime, redactName } = context;
  const params = request.params;
  const name = typeof params?.name === 'string' ? redactName(params.name) : '[invalid tool name]';
  const call = { name, outcome: 'denied' };
  calls.push(call);
  if (
    !state.initialized ||
    !validEnvelope(request) ||
    request.id === undefined ||
    !acceptsCall(params, { ...state, url })
  ) {
    return violate('MCP call was outside the fixture tool policy.');
  }

  call.arguments = params.arguments;
  call.outcome = 'started';
  state.pending = true;
  state.requestId = request.id;
  const timer = setTimeout(() => fail(new Error('The MCP fixture call timed out.')), callTimeout);
  return runTool(params, context, state)
    .then((result) => {
      runtime.signal.throwIfAborted();
      call.outcome = 'succeeded';
      state.index++;
      state.pending = false;
      send(request.id, result);
    })
    .catch(fail)
    .finally(() => clearTimeout(timer));
}

function validEnvelope(request) {
  const { id, jsonrpc } = request ?? {};
  return jsonrpc === '2.0' && (id === undefined || ['number', 'string'].includes(typeof id));
}

function handlePeer(peer, context) {
  const { wire, runtime, violate, fail, mcp, url } = context;
  const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
  const tools = fixtureTools(url, mcp.tools);
  const state = { index: 0, pending: false, initialized: false };
  const send = (id, result) => peer.write(wire.encodeMessage({ jsonrpc: '2.0', id, result }));

  function onMessage(request) {
    if (runtime.signal.aborted) return;
    const { id, method, params } = request ?? {};
    if (method === 'tools/call') return callTool(request, context, { state, send });
    if (!validEnvelope(request)) return violate('Invalid MCP request envelope.');
    if (method === 'ping' && id !== undefined) return send(id, {});
    if (method === 'initialize' && !state.initialized && id !== undefined) {
      state.initialized = true;
      return send(id, initialize(params, versions));
    }
    if (!state.initialized) return violate('MCP method before initialization.');
    return discovery(request, { send, tools, violate, fail, state });
  }

  peer.on('error', fail);
  wire.readMessages(peer, { onMessage, onError: () => violate('Invalid MCP frame.') });
}

export async function startProxy(socketPath, context) {
  let peer;
  const server = createServer((connection) => {
    if (peer) {
      connection.destroy();
      return context.violate('Unexpected additional MCP connection.');
    }
    peer = connection;
    handlePeer(peer, context);
  });
  context.runtime.defer(() => {
    peer?.destroy();
    server.close();
  });
  server.listen(socketPath);
  await once(server, 'listening', { signal: context.runtime.signal });
  server.on('error', context.fail);
}

function initialize(params, versions) {
  return {
    protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions.at(-1),
    capabilities: { tools: {} },
    serverInfo: { name: 'ainsep-fixture', version: '1' },
  };
}

function discovery({ id, method, params }, { send, tools, violate, fail, state }) {
  if (method === 'tools/list' && id !== undefined) return send(id, { tools });
  if (method === 'notifications/initialized' && id === undefined) return;
  if (method === 'notifications/cancelled' && id === undefined) {
    // OpenCode also sends cancellation when a completed tool's scope closes.
    if (state.pending && params?.requestId === state.requestId) fail(new Error('OpenCode cancelled the MCP call.'));
    return;
  }
  violate('Unexpected MCP request method.');
}
