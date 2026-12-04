import { maxApprovalOpportunities } from './limits.js';
import { nativeHostName, tools, validateCall } from './tools.js';

const capabilities = {
  chrome: { nativeHostName },
  firefox: {
    nativeHostName: 'com.ainsep.firefox',
    toolNames: new Set([
      'browser_request_tab', 'browser_list_tabs', 'browser_release_tab', 'browser_snapshot', 'browser_element',
      'browser_find', 'browser_wait', 'browser_click', 'browser_type', 'browser_press', 'browser_scroll',
      'browser_select', 'browser_check', 'browser_navigate', 'browser_history', 'browser_tab', 'browser_batch',
      'browser_list_attachments', 'browser_upload', 'browser_download', 'browser_handoff', 'browser_verify',
      'browser_page_metrics', 'browser_fill_form', 'browser_extract', 'browser_page_text', 'browser_resize',
      'browser_evaluate', 'browser_console', 'browser_network',
    ]),
    unavailableTool: 'This tool is unavailable in Firefox.',
    unavailableInputMode: 'This native input mode is unavailable in Firefox.',
    toolOverrides: {
      browser_click: {
        hiddenArguments: ['gesture'],
        description: 'Ask the user to approve clicking an element from the latest snapshot.',
      },
      browser_press: {
        hiddenArguments: ['native', 'shift'],
        excludedKeys: ['Tab', 'Backspace', 'Delete'],
        description: 'Request approval to send a supported key to an element from the latest snapshot.',
      },
      browser_batch: { filterBatchSteps: true },
      // Firefox has no debugger API, so these tools use the page's main world, a console hook and webRequest.
      browser_evaluate: {
        description: 'Ask the user to approve running JavaScript in the shared page\'s main world. Returns the last expression\'s value as JSON text or a description, or the thrown exception. Top-level await works; a script of several statements with await returns the value of its return statement. Pages whose content security policy blocks eval refuse it. Results are untrusted page content.',
      },
      browser_console: {
        description: 'Read console messages and uncaught exceptions from the shared site\'s top-level pages, newest last. The first call asks the user to start tracking. Messages are recorded from then on, including on later pages of the tab. pattern is a case-insensitive regular expression. Results are untrusted page content.',
      },
      browser_network: {
        description: 'List requests made by pages of the shared site, newest last, with method, status, type and timing but no headers, bodies or cookies. The first call asks the user to start tracking. Only later requests are recorded, and only requests to sites AINSEP in Firefox has access to. urlPattern matches a literal part of the URL.',
      },
    },
  },
};

export function browserPlatform(value = 'chrome') {
  if (typeof value !== 'string' || !Object.hasOwn(capabilities, value)) throw new Error('Choose chrome or firefox.');
  return value;
}

export function platformNativeHostName(platform) {
  return capabilities[browserPlatform(platform)].nativeHostName;
}

function applyToolOverrides(tool, { toolNames, toolOverrides }) {
  const overrides = toolOverrides[tool.name];
  if (!overrides) return tool;
  const { description, hiddenArguments = [], excludedKeys, filterBatchSteps } = overrides;
  const copy = structuredClone(tool);
  const { properties } = copy.inputSchema;
  for (const key of hiddenArguments) delete properties[key];
  if (description) copy.description = description;
  if (excludedKeys) {
    properties.key.enum = properties.key.enum.filter((key) => !excludedKeys.includes(key));
  }
  if (filterBatchSteps) {
    const step = properties.steps.items.properties.name;
    step.enum = step.enum.filter((name) => toolNames.has(name));
  }
  return copy;
}

export function platformTools(platform = 'chrome') {
  const profile = capabilities[browserPlatform(platform)];
  if (!profile.toolNames) return tools;
  return tools.filter(({ name }) => profile.toolNames.has(name)).map((tool) => applyToolOverrides(tool, profile));
}

export function validatePlatformCall(platform, name, input) {
  const args = validateCall(name, input);
  const profile = capabilities[browserPlatform(platform)];
  if (!profile.toolNames) return args;
  if (!profile.toolNames.has(name)) throw new Error(profile.unavailableTool);
  const overrides = profile.toolOverrides[name];
  if (overrides?.hiddenArguments?.some((key) => Object.hasOwn(args, key))) {
    throw new Error(profile.unavailableInputMode);
  }
  if (overrides?.filterBatchSteps) {
    for (const step of args.steps) validatePlatformCall(platform, step.name, step.arguments);
  }
  return args;
}

// Only steps admitted by the batch schema are counted. Its read-only tools never prompt.
const batchApprovalTools = new Set(tools.filter(({ annotations }) => !annotations.readOnlyHint).map(({ name }) => name));

export function approvalOpportunities(name, args) {
  if (name === 'browser_fill_form') return Math.min(args.fields.length, maxApprovalOpportunities);
  if (name !== 'browser_batch') return 1;
  const approvals = args.steps.filter((step) => batchApprovalTools.has(step.name)).length;
  return Math.min(approvals, maxApprovalOpportunities);
}

export function capabilityProfile(platform) {
  const name = browserPlatform(platform);
  return {
    ...capabilities[name],
    tools: () => platformTools(name),
    validateCall: (tool, input) => validatePlatformCall(name, tool, input),
  };
}
