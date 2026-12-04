# Browser testing

Use Playwright’s bundled Chromium or a separate Chrome for Testing install for browser automation and hand-checks. Launch it with a disposable profile. Keep the owner’s regular Google Chrome app and profile out of these runs, including runs with a temporary `--user-data-dir` or Playwright’s `channel: 'chrome'`.

# Conventions

These come from the approved [architecture plan](docs/architecture-plan.md#conventions-to-add-to-agentsmd). Paths such as `src/core` and `test/unit` describe the target layout that Phase 1 creates.

1. **Layers.** Imports go `protocol ← core ← webext ← {chrome, firefox}` and `protocol ← companion`. Core and protocol never import a browser layer.
2. **Browser checks.** Only these may check which browser is running: `src/chrome`, `src/firefox`, `src/webext`, the manifest overlays, `companion/registration`, and the data in `protocol/capabilities.js`. Core never tests `platform === …`. It tests whether an optional port exists.
3. **Dependency injection.** Core factories take `(ports, options = {})`. Core never touches `chrome.*`, `browser.*` or `globalThis` directly. Timers and IDs come from injectable defaults in `options`.
4. **Composition roots.** Only the per-browser background and panel entries and the companion CLI may touch globals.
5. **Port language.** Ports use application language (`runInPage`, `frames`). Adapters translate vendor shapes and errors into stable errors.
6. **Adding a capability.** One change adds the protocol profile entry, the port member, the contract-test expectation and the README tool table.
7. **Injected page functions** live in `core/page/` or `chrome/visual/`. They are self-contained, never import, and use `(globalThis.browser ?? globalThis.chrome)`. They are exempt from size and global-usage rules.
8. **Background listeners** are registered synchronously at top level. Timers that must survive suspension use `alarms`.
9. **Size and complexity.**
   - Lint errors enforce a maximum of 50 lines per function, excluding blank lines and comments. Tests and the named injected wrappers `operateOnDocument`, `frameGeometry`, and `observeVisualPointer` are exempt from this limit. The wrappers' inner functions follow the limit.
   - Lint errors enforce cyclomatic and cognitive complexity of at most 11, nesting depth of at most 3, and at most 3 parameters. Use required arguments followed by `options = {}` when grouping additional arguments.
   - Files over 500 lines, excluding blank lines and comments, trigger a lint warning.
   - `eslint-suppressions.json` holds only legacy violations awaiting refactoring. It must never grow and is being emptied.
10. **Tests.** `test/unit/` mirrors `src/`, `test/contract/` holds the port contract, and `test/e2e/` runs built packages. Unit tests import `src/`, never `dist/`.
11. **Core text is browser-neutral** or uses `ports.label`.
12. **One version source:** the root `package.json`. Bump `bridgeVersion` on wire changes.
13. **No bundler, TypeScript, DI container or new runtime dependency** without a recorded decision.

`npm run lint` enforces the layer and global rules through `scripts/eslint/architecture.mjs`.

## Checks before committing

Run `npm test`, `npm run lint` and `npm run format:check`. CI also runs `npm run test:coverage:check`, `npm run lint:firefox` and the Chrome for Testing smoke. ESLint treats the function size, complexity, nesting and parameter limits in convention 9 as errors. Format new files with Prettier. Files listed in `.prettierignore` predate it and are not reformatted in bulk.
