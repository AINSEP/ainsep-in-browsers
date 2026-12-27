export const toolNames = ['browser_open', 'browser_snapshot', 'browser_type', 'browser_click'];

const tabId = { type: 'integer', minimum: 1 };
const literal = (value) => ({ const: value });

// The model may submit a challenge-shaped value. CDP verification checks whether it was the right one.
const noncePattern = '^[a-f0-9]{32}$';
const shapes = (url) => [
  { url: literal(url) },
  { tabId, includeText: literal(true) },
  { tabId, selector: literal('#note'), text: { type: 'string', pattern: noncePattern } },
  { tabId, selector: literal('#apply'), gesture: literal('click') },
];

export function fixtureTools(url, upstream) {
  const inputs = shapes(url);
  return toolNames.map((name, index) => ({
    name,
    description: upstream.find((tool) => tool.name === name).description,
    inputSchema: {
      type: 'object',
      properties: inputs[index],
      required: Object.keys(inputs[index]),
      additionalProperties: false,
    },
  }));
}

function validValue([key, rule], value, expectedTab) {
  if (key === 'tabId') return Number.isSafeInteger(value) && value > 0 && value === expectedTab;
  if (rule.pattern) return typeof value === 'string' && new RegExp(rule.pattern, 'u').test(value);
  return value === rule.const;
}

export function acceptsCall(params, { url, index, tab, pending }) {
  if (pending || index >= toolNames.length || params?.name !== toolNames[index]) return false;
  const args = params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const fields = Object.entries(shapes(url)[index]);
  return (
    Object.keys(args).length === fields.length &&
    fields.every((field) => Object.hasOwn(args, field[0]) && validValue(field, args[field[0]], tab))
  );
}

export function checkToolTrace(calls) {
  return (
    calls.length === toolNames.length &&
    toolNames.every((name, index) => calls[index].name === name && calls[index].outcome === 'succeeded')
  );
}
