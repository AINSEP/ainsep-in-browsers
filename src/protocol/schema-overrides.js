import { BrowserToolError, toolFailures } from './errors.js';

const hiddenProperties = new WeakMap();

export function applySchemaOverrides(schema, overrides) {
  const { hideProperties, hideEnum, properties, items } = overrides;
  const effective = { ...schema };
  if (hideEnum) effective.enum = schema.enum.filter((value) => !hideEnum.includes(value));
  if (items) effective.items = applySchemaOverrides(schema.items, items);
  if (properties) applyPropertyOverrides(effective, properties);
  if (hideProperties) hideSchemaProperties(effective, hideProperties);
  return effective;
}

function applyPropertyOverrides(schema, overrides) {
  schema.properties = { ...schema.properties };
  for (const [key, changes] of Object.entries(overrides)) {
    schema.properties[key] = applySchemaOverrides(schema.properties[key], changes);
  }
}

function hideSchemaProperties(schema, names) {
  const hidden = new Set(names);
  schema.properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !hidden.has(key)));
  if (schema.required) schema.required = schema.required.filter((key) => !hidden.has(key));
  hiddenProperties.set(schema, hidden);
}

export function rejectHiddenProperty(input, schema) {
  const hidden = hiddenProperties.get(schema);
  if (!hidden) return;
  const argument = Object.keys(input).find((key) => hidden.has(key));
  if (argument !== undefined) {
    throw new BrowserToolError(
      `Argument "${argument}" is unavailable in this browser.`,
      toolFailures.unsupportedCapability,
    );
  }
}
