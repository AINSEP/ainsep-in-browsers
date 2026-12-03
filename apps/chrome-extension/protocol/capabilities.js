import { tools, validateCall } from './tools.js';

const firefoxNames = new Set([
  'browser_request_tab', 'browser_list_tabs', 'browser_release_tab', 'browser_snapshot', 'browser_element',
  'browser_find', 'browser_wait', 'browser_click', 'browser_type', 'browser_press', 'browser_scroll',
  'browser_select', 'browser_check', 'browser_navigate', 'browser_history', 'browser_tab', 'browser_batch',
  'browser_list_attachments', 'browser_upload', 'browser_download', 'browser_handoff', 'browser_verify',
  'browser_page_metrics', 'browser_fill_form', 'browser_extract',
]);

export function browserPlatform(value = 'chrome') {
  if (value !== 'chrome' && value !== 'firefox') throw new Error('Choose chrome or firefox.');
  return value;
}

export function platformTools(platform = 'chrome') {
  if (browserPlatform(platform) === 'chrome') return tools;
  return tools.filter(({ name }) => firefoxNames.has(name)).map((tool) => {
    if (!['browser_click', 'browser_press', 'browser_batch'].includes(tool.name)) return tool;
    const copy = structuredClone(tool);
    const { properties } = copy.inputSchema;
    if (tool.name === 'browser_click') {
      delete properties.gesture;
      copy.description = 'Ask the user to approve clicking an element from the latest snapshot.';
    } else if (tool.name === 'browser_press') {
      delete properties.native;
      delete properties.shift;
      properties.key.enum = properties.key.enum.filter((key) => !['Tab', 'Backspace', 'Delete'].includes(key));
      copy.description = 'Request approval to send a supported key to an element from the latest snapshot.';
    } else {
      const step = properties.steps.items.properties.name;
      step.enum = step.enum.filter((name) => firefoxNames.has(name));
    }
    return copy;
  });
}

export function validatePlatformCall(platform, name, input) {
  const args = validateCall(name, input);
  if (browserPlatform(platform) === 'chrome') return args;
  if (!firefoxNames.has(name)) throw new Error('This tool is unavailable in Firefox.');
  if ((name === 'browser_click' && Object.hasOwn(args, 'gesture'))
    || (name === 'browser_press' && ['native', 'shift'].some((key) => Object.hasOwn(args, key)))) {
    throw new Error('This native input mode is unavailable in Firefox.');
  }
  if (name === 'browser_batch') {
    for (const step of args.steps) validatePlatformCall(platform, step.name, step.arguments);
  }
  return args;
}
