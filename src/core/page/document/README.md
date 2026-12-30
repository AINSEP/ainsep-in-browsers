# Injected document operations

Edit the `.js.inc` files here and run `node scripts/assemble-page.mjs` from the repository root. Commit the edited parts with the regenerated `src/core/page/page.js`. The unit suite checks that they match.

The assembler concatenates these files in declaration order. They share the lexical scope of `operateOnDocument`, so each part can call helpers in another part. Chrome and Firefox serialize the resulting function into a document's isolated world. That function has no imports and needs no runtime assembly.

The generated module is checked in so the extension and source tests can load it directly. The repository's lint, type, security and coverage checks examine that module. The package includes the generated module and leaves out the source parts.
