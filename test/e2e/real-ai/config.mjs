import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { toolNames } from './policy.mjs';

export const agent = 'real-ai-fixture';
export const providerId = 'subq';
export const model = 'subq-savant-1.4';
export const modelKey = `${providerId}/${model}`;
export const openCodeVersion = '1.19.6';
export const toolId = (tool) => `ainsep_${tool}`;

// Four sequential calls and one final model response leave no room for retries.
export const turns = 5;
export const outputTokens = 1024;
// A single tool or provider request has a budget independent of the whole run.
export const callTimeout = 25_000;
export const auditPath = (root) => join(root, 'receipts', 'provider.ndjson');

export function openCodeConfig(root, { socket, node }) {
  const permission = { '*': 'deny', ...Object.fromEntries(toolNames.map((name) => [toolId(name), 'allow'])) };
  const plugin = pathToFileURL(join(root, 'opencode-config', 'provider-plugin.mjs')).href;
  return {
    model: modelKey,
    small_model: modelKey,
    enabled_providers: [providerId],
    provider: {
      [providerId]: {
        name: 'SubQ',
        npm: '@ai-sdk/openai-compatible',
        // A missing guard cannot send a provider request or authenticate.
        options: { baseURL: 'http://127.0.0.1:1', apiKey: 'fixture-placeholder', includeUsage: false },
        whitelist: [model],
        models: { [model]: { name: model, tool_call: true, limit: { context: 16_384, output: outputTokens } } },
      },
    },
    plugin: [[plugin, { model, audit: auditPath(root) }]],
    default_agent: agent,
    agent: {
      [agent]: { mode: 'primary', model: modelKey, steps: turns, permission },
      // The CLI normally spends a separate model call on a session title.
      title: { disable: true },
      summary: { disable: true },
    },
    permission,
    mcp: {
      ainsep: {
        type: 'local',
        command: [node, join(root, 'opencode-config', 'relay.mjs'), socket],
        // OpenCode merges its own environment into local MCP children before applying this override.
        environment: { SUBQ_API_KEY: '' },
        timeout: callTimeout,
        enabled: true,
      },
    },
    autoupdate: false,
    share: 'disabled',
    lsp: false,
    formatter: false,
    compaction: { auto: false, prune: false },
  };
}
