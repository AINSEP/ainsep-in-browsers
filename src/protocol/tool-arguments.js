export function validateToolArguments(input, { properties, required }) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !Object.hasOwn(properties, key)) ||
    required.some((key) => !Object.hasOwn(input, key))
  ) {
    throw new Error('Invalid tool arguments.');
  }
  for (const [key, value] of Object.entries(input)) {
    if (!matches(value, properties[key])) throw new Error(`Invalid ${key}.`);
  }
}

function matchesObject(value, schema) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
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
  return (
    value.length >= (schema.minLength ?? 0) &&
    value.length <= (schema.maxLength ?? Infinity) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value))
  );
}

function matchesInteger(value, schema) {
  return Number.isSafeInteger(value) && value >= schema.minimum && value <= (schema.maximum ?? Number.MAX_SAFE_INTEGER);
}

function matches(value, schema) {
  if (Array.isArray(schema.type)) return schema.type.some((type) => matches(value, { ...schema, type }));
  if (schema.type === 'object') return matchesObject(value, schema);
  if (schema.type === 'array') return matchesArray(value, schema);
  if (schema.type === 'integer') return matchesInteger(value, schema);
  if (typeof value !== schema.type || (schema.enum && !schema.enum.includes(value))) return false;
  return typeof value !== 'string' || matchesString(value, schema);
}
