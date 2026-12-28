# Browser testing

## Shared gotchas (TEMPORARY cross-product link, owner 2026-12-05; remove later)
Before debugging a CI, Codex, Jini-package, packaging or database problem, search the shared gotchas file for the symptom (don't read it whole): `rg -n "<error text>" /Users/la/Programming/Tovu/docs/gotchas.md`. When you hit something other apps' agents will likely hit, add an entry there in its format. This local path links products together on purpose for now; it is scheduled to be replaced, so don't build on it.

Use Playwright’s bundled Chromium or a separate Chrome for Testing install for browser automation and hand-checks. Launch it with a disposable profile. Keep the owner’s regular Google Chrome app and profile out of these runs, including runs with a temporary `--user-data-dir` or Playwright’s `channel: 'chrome'`.

# Bug fixes: 5 Whys

For every repeat bug, every failing end-to-end or AI scenario, and every bug seen in more than one product, ask "why" five times, answering each from evidence (logs, code, CI output), and stop at a structural cause. Name the layer it lives in (this repo, a shared dependency, or a template). The fix commit carries one line: `Root: <structural cause>`.

# Conventions

These come from the approved [architecture plan](docs/architecture-plan.md#conventions-to-add-to-agentsmd). Paths such as `src/core` and `test/unit` describe the target layout that Phase 1 creates.

1. **Layers.** Imports go `protocol ← core ← webext ← {chrome, firefox}` and `protocol ← companion`. Core and protocol never import a browser layer.
2. **Browser checks.** Only these may check which browser is running: `src/chrome`, `src/firefox`, `src/webext`, the manifest overlays, `companion/registration`, and the data in `protocol/capabilities.js`. Core never tests `platform === …`. It tests whether an optional port exists.
3. **Dependency injection.** Core factories take `(ports, options = {})`. Core never touches `chrome.*`, `browser.*` or `globalThis` directly. Timers and IDs come from injectable defaults in `options`.
4. **Composition roots.** Only the per-browser background and panel entries and the companion CLI may touch globals.
5. **Port language.** Ports use application language (`runInPage`, `frames`). Adapters translate vendor shapes and errors into stable errors.
6. **Adding a capability.** One change adds the protocol profile entry, the port member, the contract-test expectation and the README tool table. Adding an MCP tool also requires an entry in protocol order in the [tool and UI parity list](docs/tool-ui-parity.json).
7. **Injected page functions** live in `core/page/` or `chrome/visual/`. They are self-contained, never import, and use `(globalThis.browser ?? globalThis.chrome)`. Only the outer wrappers are exempt from the function-size rule. Their inner functions obey every rule that applies to the file. The global-usage exemption still applies to the injected files.
8. **Background listeners** are registered synchronously at top level. Timers that must survive suspension use `alarms`.
9. **Size and complexity.**
   - Lint errors (Oxlint) enforce a maximum of 50 lines per function, excluding blank lines and comments. The size rule exempts `*.test.js` and `*.test.mjs` files, `test/unit/`, `test/contract/`, `test/fixtures/`, top-level `test/*.mjs` scripts, and the top-level injected wrappers `operateOnDocument`, `pageMetricsEntry`, `frameGeometry`, `observeVisualPointer`, `evaluateRequestedPageScript`, `hookPageConsole`, and `syntheticInput`.
   - Lint errors enforce cyclomatic and cognitive complexity of at most 11, nesting depth of at most 3, and at most 3 parameters. When grouping additional arguments, use required arguments first, then one options object.
   - Files over 500 lines, excluding blank lines and comments, trigger a lint warning.
   - `eslint-suppressions.json` is empty and must stay empty. Fix a violation instead of suppressing it, and do not add `eslint-disable` comments.
10. **Tests.** `test/unit/` mirrors `src/`, `test/contract/` holds the port contract, and `test/e2e/` runs built packages. Unit tests import `src/`, never `dist/`. Every measured file must reach 100% coverage for lines, branches, functions and statements. Coverage measures JavaScript files under `src/**` and `apps/**` and all `.mjs`, `.js` and `.cjs` files under `scripts/**`, with release-builder scripts reported separately. The three coverage harness files `scripts/coverage/coverage.mjs`, `scripts/coverage/loader.mjs` and `scripts/coverage/register.mjs` run outside the measured code to install and collect instrumentation. The baseline requires 100% in both aggregate reports and forbids per-file floors. Each coverage-ignore directive requires a reason after ` -- ` in the same comment. The ignore count must match the baseline and can only shrink.
11. **Core text is browser-neutral** or uses `ports.label`.
12. **One version source:** the root `package.json`. Bump `bridgeVersion` on wire changes.
13. **No bundler, TypeScript, DI container or new runtime dependency** without a recorded decision. `jsdom` is a recorded test-only devDependency for DOM unit tests. `tsrs` (the Rust TypeScript checker, for the blocking JavaScript type check) and `oxlint` are recorded devDependencies (see the architecture plan's decisions). None of them ships, and source files stay JavaScript.
14. **Why-comments.** Explain why a regular expression, magic number, timing choice, or browser workaround is needed. Put the comment at the end of the line or on a comment line within the preceding three lines.

`npm run lint` enforces the layer and global rules through `scripts/eslint/architecture.mjs`.

## Type checking and linting

- **Type check with `tsrs` only.** Never run `tsc`, here or in CI, and do not add a script, workflow, hook or instruction that calls it.
- **When `tsrs` is wrong where `tsc` was right** (a missed error, a false error, a crash or different output), record it under "tsrs mismatches" in the [architecture plan](docs/architecture-plan.md#tsrs-mismatches) with the `tsrs` version, the smallest code that shows it, what was expected, what happened and the workaround. Never put `tsc` back without the owner's approval. A real error that was missed before is not a mismatch: fix the code.
- **Lint with Oxlint first.** A rule goes in `.oxlintrc.json` when Oxlint supports it. ESLint keeps only what Oxlint does not cover (cognitive complexity, the architecture and log-safety rules, `no-dupe-args`, `no-octal`, and the extra cases of `no-irregular-whitespace` and `no-redeclare`) and runs only in CI. `eslint.config.mjs` turns off the rules listed in `.oxlintrc.json`.

## Checks before committing

Run `npm run lint:ox`, `npx --no-install tsrs -p tsconfig.json` and `npm run format:check`, plus the tests that cover your change. ESLint and the full test suite run in CI. `npm install` sets `core.hooksPath` to `.githooks`, whose pre-commit hook runs Prettier and Oxlint on the staged files only. CI runs the unit tests once, through `npm run test:coverage:check` (which runs `npm test` under coverage). It also runs `npm run lint`, `npm run lint:firefox` and the Chrome for Testing smoke. Both linters treat the function size, complexity, nesting and parameter limits in convention 9 as errors. Format new files with Prettier. Files listed in `.prettierignore` predate it and are not reformatted in bulk.

## Quality gates

The CI workflow runs on pull requests that are ready for review, pushes to `main`, and manual dispatch from GitHub Actions. Draft pull requests skip every job until they are marked ready. A newer commit replaces an unfinished run on the same branch; manual runs replace only earlier manual runs of that branch, and runs on `main` are never cancelled. The test browser versions are pinned in the `env` block of the workflow. The Quality gates job reports each step's outcome and fails if a gate listed in `BLOCKING_GATES` did not succeed.

| Gate | What it guards | Policy | CI command |
| --- | --- | --- | --- |
| Oxlint | Recommended JavaScript rules, function size, complexity, nesting and parameter limits, and `process.env` reads | Blocking (lint job) | `npm run lint:ox` |
| ESLint and Prettier | Layer and global rules, cognitive complexity, the few rules Oxlint does not cover, and formatting | Blocking (lint job) | `npm run lint`, `npm run format:check` |
| Unit tests and coverage | Every unit test passes and every measured file has 100% line, branch, function and statement coverage | Blocking (unit job) | `npm run test:coverage:check` (runs `npm test` under coverage) |
| Coverage baseline | Lowered aggregate floors, a re-added per-file map, or more coverage-ignore directives | Blocking on pull requests | `node scripts/coverage/baseline-guard.mjs "origin/$BASE_REF"` |
| Chrome and Firefox smoke | The packaged extensions load and work in headless Chrome for Testing and Firefox | Blocking (smoke jobs) | See the smoke jobs in `.github/workflows/ci.yml` |
| Agent scenarios | Packaged extensions driven headless through the companion and MCP against fixture pages | Blocking | See the scenario jobs in `.github/workflows/ci.yml` |
| Every-tool behavior coverage | Each browser’s live MCP inventory must match outcome evidence from passing local-fixture scenarios, with no new exceptions | Blocking (tool coverage job, plus the exception ratchet on pull requests) | `node test/e2e/scenarios/coverage-gate.mjs` with both scenario report directories |
| Gitleaks | Secrets in the full Git history | Blocking | `gitleaks git --redact --verbose --exit-code 1 --config .gitleaks.toml .` |
| npm audit | High and critical advisories in tracked package locks | Blocking | `npm audit --audit-level=high` in each eligible package directory |
| Semgrep | Dynamic JavaScript, unsafe HTML and script injection, and weakened browser/companion identity checks | Blocking | `semgrep --error --metrics=off --config .semgrep/` with `--baseline-commit` set to the PR base SHA on pull requests |
| Semgrep rule tests | Expected matches and exceptions for every local rule | Blocking | From `.semgrep/`, run `semgrep --test . --metrics=off --strict --json`. CI checks that each rule has at least one expected match. |
| Dependency cruiser | Import layers, adapter boundaries, public entries, cycles, unresolved imports, and runtime imports of development dependencies | Blocking | `npm run lint:deps` |
| Manifest permissions | Changes to generated Chrome and Firefox permissions, content script match patterns, external connections, or web-accessible resources | Blocking | `npm run test:coverage:check` in the unit test job |
| Firefox package lint | Packaging and WebExtension manifest errors | Blocking | `npm run lint:firefox` in the lint job |
| Knip | Unused files, exports, dependencies and devDependencies | Blocking | `npm run lint:unused` |
| Why-comments | Regular expressions, literal delays, and magic numbers on added JavaScript source lines | Blocking on pull requests | `node scripts/why-comments.mjs "origin/$BASE_REF"` |
| Log safety | Raw error objects and stack traces in console output from source, apps and scripts | Blocking | `./node_modules/.bin/eslint src apps scripts` |
| Tool and UI parity | One sidebar or browser equivalent or a reason for each MCP tool, in protocol order | Blocking | `node --test test/unit/protocol/tool-ui-parity.test.mjs` |
| JavaScript type check | TypeScript diagnostics from `tsrs` in `src` and `apps` | Blocking | `npm run typecheck` |
| Pre-commit hook | Prettier and Oxlint on staged files | Local only, before each commit | `.githooks/pre-commit` |
