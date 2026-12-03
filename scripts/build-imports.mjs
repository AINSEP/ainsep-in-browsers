import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Linter } from 'eslint';
import { parse } from 'parse5';
import { resolvePackagePath } from './build-files.mjs';

const linter = new Linter();
const localImport = /^\.{1,2}(?:\/|$)/;
const externalUrl = /^(?:[\w+.-]+:|\/\/|[?#])/;

function scriptReferences(source, file) {
  const errors = linter.verify(source, [{ languageOptions: { sourceType: 'module' } }], { allowInlineConfig: false });
  if (errors.length) throw new Error(`${file}:${errors[0].line} ${errors[0].message}`);
  return linter
    .getSourceCode()
    .ast.body.map((statement) => statement.source?.value)
    .filter((reference) => localImport.test(reference ?? ''));
}

function htmlReferences(node) {
  const attribute = { script: 'src', link: 'href' }[node.tagName];
  const reference = node.attrs?.find(({ name }) => name === attribute)?.value;
  const references = reference && !externalUrl.test(reference) ? [reference] : [];
  return [...references, ...(node.childNodes ?? []).flatMap(htmlReferences)];
}

const readers = new Map([
  ['.js', scriptReferences],
  ['.mjs', scriptReferences],
  ['.html', (source) => htmlReferences(parse(source))],
]);

export async function verifyPackageImports(directory, entries) {
  const files = new Set([...entries, 'manifest.json']);
  for (const file of entries) {
    const references = readers.get(extname(file));
    if (!references) continue;
    const source = await readFile(join(directory, file), 'utf8');
    for (const reference of references(source, file)) {
      if (!files.has(resolvePackagePath(reference, file))) {
        throw new Error(`${file} references ${reference}, which does not resolve inside the package.`);
      }
    }
  }
}
