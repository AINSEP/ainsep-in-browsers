import assert from 'node:assert/strict';
import test from 'node:test';
import { hasControllerToolHandler } from '../../src/core/controller/dispatch.js';
import { companionTools } from '../../src/protocol/capabilities.js';
import { tools } from '../../src/protocol/tools.js';

test('every advertised tool has an explicit route in the controller or MCP session', () => {
  for (const { name } of tools) {
    assert.equal(hasControllerToolHandler(name), !companionTools.has(name), name);
  }
  assert.equal(hasControllerToolHandler('browser_unregistered'), false);
});
