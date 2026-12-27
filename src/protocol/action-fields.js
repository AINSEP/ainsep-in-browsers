import { BrowserToolError, toolFailures } from './errors.js';

export function checkActionFields(input, variants) {
  const { action } = input;
  if (!Object.hasOwn(variants, action)) throw invalidCombination(`Unknown action "${action}".`);
  const { required = [], optional = [] } = variants[action];
  const missing = required.find((key) => !Object.hasOwn(input, key));
  if (missing !== undefined) throw invalidCombination(`Action "${action}" requires "${missing}".`);
  const allowed = new Set(['action', ...required, ...optional]);
  const unused = Object.keys(input).find((key) => !allowed.has(key));
  if (unused !== undefined) throw invalidCombination(`Argument "${unused}" does not apply to action "${action}".`);
}

function invalidCombination(message) {
  return new BrowserToolError(message, toolFailures.invalidCombination);
}
