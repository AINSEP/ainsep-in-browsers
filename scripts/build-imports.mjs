import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { parse as parseCss, walk as walkCss } from 'css-tree';
import { Linter } from 'eslint';
import { parse } from 'parse5';
import { resolvePackagePath } from './build-files.mjs';

const linter = new Linter();
const localImport = /^(?:\.{1,2}(?:\/|$)|\/(?!\/))/;
const externalUrl = /^(?:[\w+.-]+:|\/\/|[?#])/;
const htmlAssets = new Map([
  ['script', ['src']],
  ['link', ['href']],
  ['img', ['src']],
  ['iframe', ['src']],
  ['video', ['src', 'poster']],
  ['source', ['src']],
  ['object', ['data']],
]);

function literalImport(source) {
  if (source.type === 'Literal') return source.value;
  if (source.type === 'TemplateLiteral' && !source.expressions.length) return source.quasis[0].value.cooked;
}

function scriptReferences(source, file) {
  const references = [];
  const collect = {
    create: () => ({
      'ImportDeclaration, ExportAllDeclaration, ExportNamedDeclaration[source.value]'(node) {
        references.push(node.source.value);
      },
      ImportExpression(node) {
        const reference = literalImport(node.source);
        if (typeof reference === 'string') references.push(reference);
      },
    }),
  };
  const config = { plugins: { packaging: { rules: { collect } } }, rules: { 'packaging/collect': 'error' } };
  const errors = linter.verify(source, [config], { allowInlineConfig: false });
  if (errors.length) throw new Error(`${file}:${errors[0].line} ${errors[0].message}`);
  return references;
}

function localUrls(references) {
  return references
    .map((reference) => reference.trim())
    .filter((reference) => reference && !externalUrl.test(reference));
}

function cssReferences(source, context) {
  const references = [];
  const tree = parseCss(source, { context, parseCustomProperty: true });
  walkCss(tree, { visit: 'Url', enter: ({ value }) => references.push(value) });
  // Quoted imports use a String node. Other CSS strings can be ordinary text.
  walkCss(tree, {
    visit: 'Atrule',
    enter(node) {
      if (node.name.toLowerCase() !== 'import') return;
      const path = node.prelude?.children.first;
      if (path?.type === 'String') references.push(path.value);
    },
  });
  return localUrls(references);
}

function elementReferences({ tagName, attrs, childNodes }) {
  const paths = htmlAssets.get(tagName) ?? [];
  const references = [];
  for (const { name, value } of attrs ?? []) {
    if (paths.includes(name)) references.push(...localUrls([value]));
    if (name === 'style') references.push(...cssReferences(value, 'declarationList'));
  }
  if (tagName === 'style') {
    for (const { value } of childNodes) references.push(...cssReferences(value, 'stylesheet'));
  }
  return references;
}

function htmlReferences(node) {
  return [
    ...elementReferences(node),
    ...(node.childNodes ?? []).flatMap(htmlReferences),
    ...(node.content ? htmlReferences(node.content) : []),
  ];
}

const scripts = new Set(['.js', '.mjs']);
const readers = new Map([
  ['.js', scriptReferences],
  ['.mjs', scriptReferences],
  ['.html', (source) => htmlReferences(parse(source))],
  ['.css', (source) => cssReferences(source, 'stylesheet')],
]);

export async function verifyPackageImports(directory, entries, { readFile: read = readFile } = {}) {
  const files = new Set([...entries, 'manifest.json']);
  for (const file of entries) {
    const extension = extname(file);
    const references = readers.get(extension);
    if (!references) continue;
    const source = await read(join(directory, file), 'utf8');
    for (const reference of references(source, file)) {
      if ((scripts.has(extension) && !localImport.test(reference)) || !files.has(resolvePackagePath(reference, file))) {
        throw new Error(`${file} references ${reference}, which does not resolve inside the package.`);
      }
    }
  }
}
