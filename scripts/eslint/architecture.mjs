import { relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// This entry point is the only way to reuse the core rule. The RuleTester cases in
// test/unit/scripts/architecture.test.mjs catch ESLint changes that break it.
import { builtinRules } from 'eslint/use-at-your-own-risk';

const functionSize = builtinRules.get('max-lines-per-function');
const [objectOption, integerOption] = functionSize.meta.schema[0].oneOf;

function isTopLevelDeclaration({ parent }) {
  if (parent.type === 'Program') return true;
  return parent.type === 'ExportNamedDeclaration' && parent.parent.type === 'Program';
}

function isExemptFunction(node, exempt) {
  const { parent } = node;
  const name = node.id?.name;
  if (parent.type === 'ExportDefaultDeclaration') return exempt.has(name ?? 'default');
  if (node.type === 'FunctionDeclaration') return isTopLevelDeclaration(node) && exempt.has(name);
  if (parent.type !== 'VariableDeclarator') return false;

  const declaration = parent.parent;
  return (
    (declaration.kind === 'const' || declaration.kind === 'let') &&
    isTopLevelDeclaration(declaration) &&
    (exempt.has(name) || exempt.has(parent.id.name))
  );
}

const functionSizeWithExemptions = {
  meta: {
    ...functionSize.meta,
    schema: [
      {
        oneOf: [
          {
            ...objectOption,
            properties: { ...objectOption.properties, exempt: { type: 'array', items: { type: 'string' } } },
          },
          integerOption,
        ],
      },
    ],
  },
  create(context) {
    const listeners = functionSize.create(context);
    const exempt = new Set(context.options[0]?.exempt);
    if (!exempt.size) return listeners;
    return Object.fromEntries(
      Object.entries(listeners).map(([type, check]) => [
        type,
        (node) => {
          if (!isExemptFunction(node, exempt)) check(node);
        },
      ]),
    );
  },
};

const src = fileURLToPath(new URL('../../src/', import.meta.url));
const layerImports = {
  protocol: ['protocol'],
  core: ['core', 'protocol'],
  webext: ['webext', 'core', 'protocol'],
  chrome: ['chrome', 'webext', 'core', 'protocol'],
  firefox: ['firefox', 'webext', 'core', 'protocol'],
  companion: ['companion', 'protocol'],
};
const browserGlobals = [
  'chrome',
  'browser',
  'globalThis',
  'window',
  'self',
  'document',
  'navigator',
  'location',
  'localStorage',
];
const pathSpecifier = /^(?:\.{1,2}(?:\/|$)|\/|file:)/i;
const urlSpecifier = /^[a-z][a-z\d+.-]*:/i;

function layerOf(file) {
  return relative(src, file).split(sep, 1)[0];
}

function importedLayer(specifier, importer) {
  try {
    const target = new URL(specifier, pathToFileURL(importer));
    return layerOf(fileURLToPath(target));
  } catch {
    return undefined;
  }
}

function permitsImport(specifier, importer, layer) {
  if (pathSpecifier.test(specifier)) return layerImports[layer].includes(importedLayer(specifier, importer));
  return layer === 'companion' && (specifier.startsWith('node:') || !urlSpecifier.test(specifier));
}

export default {
  rules: {
    'max-lines-per-function': functionSizeWithExemptions,
    'layer-imports': {
      meta: {
        schema: [],
        messages: {
          computed: 'Use a literal module path so the layer can be checked.',
          layer: 'The {{layer}} layer cannot import "{{specifier}}".',
        },
      },
      create(context) {
        const importer = resolve(context.cwd, context.physicalFilename);
        const layer = layerOf(importer);
        if (!Object.hasOwn(layerImports, layer)) return {};

        function check({ source }) {
          if (!source) return;
          const specifier =
            source.type === 'TemplateLiteral' && source.expressions.length === 0
              ? source.quasis[0].value.cooked
              : source.value;
          if (typeof specifier !== 'string') return context.report({ node: source, messageId: 'computed' });
          if (permitsImport(specifier, importer, layer)) return;
          context.report({ node: source, messageId: 'layer', data: { layer, specifier } });
        }

        return {
          ImportDeclaration: check,
          ExportNamedDeclaration: check,
          ExportAllDeclaration: check,
          ImportExpression: check,
        };
      },
    },
    'no-browser-globals': {
      meta: {
        schema: [],
        messages: { global: 'Pass {{name}} in as a dependency instead of using the browser global.' },
      },
      create(context) {
        function report({ identifier }) {
          context.report({ node: identifier, messageId: 'global', data: { name: identifier.name } });
        }

        return {
          Program(node) {
            const scope = context.sourceCode.getScope(node);
            for (const name of browserGlobals) {
              const variable = scope.set.get(name);
              if (variable && variable.defs.length === 0) variable.references.forEach(report);
            }
            // Also report references when the parser has no declaration for the browser global.
            for (const reference of scope.through) {
              if (browserGlobals.includes(reference.identifier.name)) report(reference);
            }
          },
        };
      },
    },
  },
};
