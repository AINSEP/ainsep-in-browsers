import { BrowserToolError, toolFailures } from './errors.js';
import { applySchemaOverrides } from './schema-overrides.js';
import { tools, validateDefinition } from './tools.js';

/**
 * @typedef {{ description?: string, schema?: import('./schema-overrides.js').SchemaOverrides }} ToolOverride
 * @typedef {{ unavailableTools?: Record<string, string>, toolOverrides?: Record<string, ToolOverride> }} ToolProfile
 */

/** @param {ToolProfile} profile */
export function compileToolProfile({ unavailableTools = {}, toolOverrides = {} }) {
  const advertised = structuredClone(tools).filter(({ name }) => !Object.hasOwn(unavailableTools, name));
  const catalogue = advertised.map((tool) => overrideTool(tool, toolOverrides[tool.name]));
  filterBatchSteps(catalogue);
  const byName = new Map(catalogue.map((tool) => [tool.name, tool]));

  function validateCall(name, input) {
    if (Object.hasOwn(unavailableTools, name)) {
      throw new BrowserToolError(unavailableTools[name], toolFailures.unsupportedCapability);
    }
    return validateDefinition(byName.get(name), input, validateCall);
  }

  return { tools: () => structuredClone(catalogue), validateCall };
}

function overrideTool(tool, /** @type {ToolOverride} */ overrides = {}) {
  const { description = tool.description, schema } = overrides;
  const inputSchema = schema ? applySchemaOverrides(tool.inputSchema, schema) : tool.inputSchema;
  return { ...tool, description, inputSchema };
}

function filterBatchSteps(catalogue) {
  const batch = catalogue.find(({ name }) => name === 'browser_batch');
  if (!batch) return;
  const available = new Set(catalogue.map(({ name }) => name));
  const stepName = batch.inputSchema.properties.steps.items.properties.name;
  stepName.enum = stepName.enum.filter((name) => available.has(name));
}
