import { rejectHiddenProperty } from './schema-overrides.js';

export function validateToolArguments(input, schema) {
  if (!isObject(input)) throw new Error('Invalid tool arguments.');
  rejectHiddenProperty(input, schema);
  const { properties, required } = schema;
  if (
    Object.keys(input).some((key) => !Object.hasOwn(properties, key)) ||
    required.some((key) => !Object.hasOwn(input, key))
  ) {
    throw new Error('Invalid tool arguments.');
  }
  for (const [key, value] of Object.entries(input)) {
    if (!matches(value, properties[key])) throw new Error(`Invalid ${key}.`);
  }
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function matchesObject(value, schema) {
  if (!isObject(value)) return false;
  rejectHiddenProperty(value, schema);
  const { required = [], properties = {} } = schema;
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, field]) =>
      Object.hasOwn(properties, key) ? matches(field, properties[key]) : schema.additionalProperties === true,
    )
  );
}

function matchesArray(value, schema) {
  return (
    Array.isArray(value) &&
    value.length >= (schema.minItems ?? 0) &&
    (!schema.uniqueItems || new Set(value).size === value.length) &&
    value.every((item) => matches(item, schema.items))
  );
}

function matchesString(value, schema) {
  const { minLength = 0, maxLength = Infinity, pattern } = schema;
  // JSON Schema counts code points. Counting UTF-16 units suffices when neither bound can distinguish them.
  const length = minLength > 1 || value.length > maxLength ? Array.from(value).length : value.length;
  return (
    length >= minLength &&
    length <= maxLength &&
    // Schema patterns enforce formats that length checks cannot, such as refs and dates.
    (!pattern || new RegExp(pattern).test(value))
  );
}

function matchesNumber(value, { minimum = -Infinity, maximum = Infinity, exclusiveMinimum = -Infinity }) {
  return Number.isFinite(value) && value >= minimum && value <= maximum && value > exclusiveMinimum;
}

function matches(value, schema) {
  if (schema.anyOf) return schema.anyOf.some((alternative) => matches(value, alternative));
  if (schema.enum && !schema.enum.includes(value)) return false;
  const { type } = schema;
  if (Array.isArray(type)) return type.some((entry) => matchesType(value, schema, entry));
  return matchesType(value, schema, type);
}

function matchesType(value, schema, type) {
  if (type === 'object') return matchesObject(value, schema);
  if (type === 'array') return matchesArray(value, schema);
  if (type === 'integer') return Number.isSafeInteger(value) && matchesNumber(value, schema);
  if (type === 'number') return matchesNumber(value, schema);
  if (typeof value !== type) return false;
  return type !== 'string' || matchesString(value, schema);
}
