# Architecture plan: shared core, Chrome layer, Firefox layer

The owner approved this plan on 2026-12-02. Gemini 4 Neon reviewed it the same day through Antigravity and returned "approve with changes". Those changes are folded in below and listed under [Review amendments](#review-amendments).

Sources: a code review, an architecture review and a tooling-gap review, all read-only, against `main` at `ab077d3`.

## Goals

- One shared, browser-agnostic core, plus a Chrome layer and a Firefox layer.
- A build script that produces a separate, loadable package for each browser, in both dev and release modes.
- Modular code with injected dependencies and explicit interfaces (ports), so later changes stay local, without ceremony a two-browser extension doesn't need.
- No bundler, TypeScript, DI container or npm workspaces unless a recorded decision adds them. (`tsrs` type checks the JavaScript; see the decisions below.)

## Current problems

1. **The browser is chosen at runtime and branched throughout shared code.** `lib/extension-api.js` picks the browser, and code branches on it in about 20 places:
   - `background.js` and `panel.js`;
   - `browser.js` and `native-companion.js`;
   - `profile.js` and `tool-platform.js`;
   - `workflow-panel.js` (`chrome.permissions.request`);
   - Chrome wording in `controller.js` and `tools.js`.

   `panel.js` imports `controller.js`, `visual-panel.js` and `visual-recording.js`, so the Firefox sidebar loads Chrome-only code. `browser.js` and `exports.js` statically import `capture.js`, `diagnostics.js` and `debugger-lease.js`. The Firefox XPI ships all of it.
2. **The tool protocol lives in the wrong tree.** `tools.js`, `tool-platform.js` and `profile.js` sit in `apps/chrome-extension/lib`, yet the native companion imports them. `tools.js` is the most depended-on module (Ca 8, Ce 0).
3. **Capabilities are implicit.** The Firefox allowlist in `tool-platform.js` and the controller's optional-member probes are not tied together.
4. **Raw `chrome`/`browser` namespaces are passed in as service locators.** `createBrowser`, `createNativeCompanion`, `createLocalExports` and `createDialogTracker` take them, and `background.js` and `panel.js` reach for globals.
   - `createController` already injects `now` and `newId`, but it still calls `setTimeout` directly.
   - `workflows.js`, `visual-recording.js` and `native-companion.js` call timers and IDs directly.
5. **Oversized units:**
   - `createController`: 923 lines
   - the `background.js` port router: two handlers of 130 and 116 lines
   - `serveMcp`: 136 lines; `startCompanion`: 105
   - `capture.js`: functions of 124 and 84 lines
   - `diagnostics.js` `sample`: 112 lines
   - `panel.js` `render`: 111 lines
6. **The version is duplicated in six places, and root `package.json` has none.** The six are both manifests, `apps/chrome-extension/package.json`, `tools.js` `ainsepVersion`, and both `agent-plugin` `plugin.json` files.
7. **Naming and test layout:** `chrome-extension` and `chrome-native-host` names, tests next to source, and smoke harnesses in the extension root.

## Target layout

```
package.json              single version source (add "version")
src/
  package.json            {"type":"module"} (must ship in the portable ZIP)
  protocol/               tools.js, capabilities.js (data-driven per-browser profiles), profile.js
  core/
    manifest.base.json
    ports.js              JSDoc typedefs for the ports
    background.js         createBackground(ports, options); binds listeners synchronously
    panel-router.js       command table (was the background.js port switch)
    controller/           sessions, approvals, reads, actions, native-tools, dispatch
    browser.js, urls.js
    file-export.js        fetch/verify/save core (prepareUrl injected)
    workflows.js, native-companion.js, providers.js, tabs.js, scoped-document.js, browser-deadline.js
    frame-chain.js        background half of today's embedded.js
    page/                 page.js, frame-geometry.js (injected; self-contained)
    panel/                panel.css, panel-core.js (startPanel), workflow-panel.js
    icons/
  webext/                 shared WebExtension adapter (tabs, scripting, webNavigation, storage,
                          alarms, permissions, notifications), used by both browsers
  chrome/                 -> dist/chrome/platform/
    manifest.json (overlay), panel.html, background.js, panel.js, ports.js (webext + overrides)
    debugger-lease, capture, diagnostics, dialogs, interactions, exports.js (offscreen + PDF)
    offscreen/downloads.html, downloads.js
    visual/               recording, panel, overlays, gif, visual-pointer.js (injected)
  firefox/                -> dist/firefox/platform/
    manifest.json (overlay), panel.html, background.html, background.js, panel.js, ports.js
  companion/              native host, MCP server, CLI; registration/{chrome,firefox}.mjs
test/  unit/ contract/ e2e/  (mirroring src/ filenames inside unit/)
scripts/  build.mjs, release.mjs, coverage/
```

Each browser folder is copied into its package as `platform/`, next to `core/`, `webext/` and `protocol/`. Relative imports therefore resolve the same way in `src/` and `dist/`. Core never imports `platform/`.

`panel.html` lives in each browser folder as a thin shell. It loads `../core/panel/panel.css` and its own `panel.js`, which calls `startPanel(ports, features)`. That is how core avoids referencing `platform/`. The Chrome shell adds the visual-recording markup.

### Ports

Each port is a plain object built in `<browser>/ports.js`, mostly by `webext/` plus small per-browser overrides:

| Port | What it provides |
|---|---|
| `browser` | `tab`, `activeTab`, `frames` (normalised), `hasAccess`, `navigate`, `openTab`, `openBackgroundTab`, `focusTab`, `closeTab`, `groupTab`, `ungroupTab`, `runInPage` |
| `files` | `download`, `exportPdf?` |
| `nativeChannel` | `connect(host)` returning `{post, onMessage, onClose(error)}`; hides `lastError` vs `port.error` |
| `storage`, `alarms`, `notifications`, `permissions` | |
| `ui` | `installActionBehavior` (called synchronously from the click handler), `setBadge`, `currentWindow` |
| `events` | tab, navigation, permission and panel-connect events, plus `onTabDetached?` |
| optional, Chrome today | `nativeInput` (pointer and keyboard), `capture`, `dialogs`, `diagnostics`, `recording` |
| `capabilities`, `label` | the browser's profile from `protocol/capabilities.js`, and its display name |

`clock` and `ids` are not ports. Factories take optional `{ now, setTimeout, newId }` defaults, the way `createController` already does, and tests use Node's `mock.timers`.

A single contract test checks that each browser's optional ports match its `capabilities`, and that both browsers' `ports.js` expose the required members.

## Background runtime rules

Chrome runs an MV3 service worker. Firefox runs an MV3 event page. Both are suspended when idle.

- Register every event listener synchronously during top-level evaluation, with no `await` before binding. This covers `onConnect`, `onStartup`, `onAlarm`, `tabs.*`, `webNavigation.*` and `action.onClicked`.
- On Firefox, `action.onClicked` must call `sidebarAction.open()` synchronously, inside the user gesture.
- Timers that must survive suspension use `alarms`, not `setTimeout`. That covers companion retry backoff and Firefox blob revocation (`exports.js:131`). Short timers inside an active request may stay in memory.
- No DOM or blob URLs in the Chrome background.

## Build

`scripts/build.mjs --browser chrome|firefox|all --mode dev|release [--watch]`:

1. Copies `protocol/`, `core/`, `webext/` and `src/<browser>` (as `platform/`) into `dist/<browser>/`.
2. Writes `manifest.json` as a shallow merge of the base and the overlay. Permissions are unioned, and the version comes from the root `package.json`.
   - In `dev` mode, the Chrome manifest gets a fixed `key`, which pins the unpacked extension ID.
   - In `release` mode, the `key` is stripped for the store.
3. Writes the version into the plugin JSON files and `protocol/tools.js`, or checks that they match.
4. Fails if a file the manifest references is missing, or a static import does not resolve inside the package.

Layer and global-usage rules live in ESLint, not in the build.

`scripts/release.mjs` replaces `build-release.mjs`. It builds both browsers in release mode, then writes these to `dist/release/` with checksums:

- the Chrome ZIP;
- the Firefox XPI, after `web-ext lint`, with the `ainsep.local` add-on ID checked explicitly;
- the agent-plugin ZIP;
- the portable ZIP, which includes `src/package.json`.

## Native messaging

Fix this before adding the Chromium, Chrome for Testing or `--user-data-dir` installer targets:

- Make launcher filenames and socket names unique per browser and profile alias. Today they are a single `chrome-native-host` launcher and a single `bridge.sock`. A second Chromium-family registration would overwrite the first one's expected origin and collide on the socket.
- Keep Firefox's positional `$1 $2` launcher contract.
- Firefox has no per-profile native-host directory. The smoke tests use their own path.
- The `apps/chrome-native-host/ainsep.mjs` shim must re-export the new entry, so `install` writes the new path into launchers, not the shim's path.

## Phases

### Phase 0: safety net

1. CI: Node unit tests and a Linux Chromium smoke test. Change `coverage.mjs --check` from 100% to a ratchet at the current level, about 74% of lines.
2. ESLint and a formatter:
   - `max-lines-per-function` 50 as a warning;
   - gates on new code: `sonarjs/cognitive-complexity` 15 and `max-depth` 4;
   - `web-ext lint` for Firefox.
3. Native messaging: unique launcher and socket names per alias (see above), then installer targets for Chromium, Chrome for Testing and `--user-data-dir`.
4. Fix the stale statements in `docs/parity.md`. Add a test that the parity and README counts match `platformTools()`.
5. Add the conventions below to `AGENTS.md`.

### Phase 1: restructure

Use a strangler migration. The full test suite and both browser smoke tests must pass after every step.

0. Save golden baselines: both manifests, the archive file lists, the test count, and the coverage numbers.
1. Add `version` to root `package.json`. Add manifest overlays and `build.mjs` in the current tree. The generated manifests must deep-equal today's.
2. Extract `protocol/`. The companion stops importing extension code.
3. Split `browser.js`, `exports.js` and `embedded.js` into core and Chrome parts. Stop `panel.js` from importing `controller.js` (`maxAttachmentBytes` moves to `protocol/`) and the visual modules (the Chrome entry injects them). This must happen before step 4 so Firefox stops loading Chrome-only code.
4. Introduce ports in place:
   - add `webext/` and each browser's `ports.js`, plus background and panel entries and `panel.html` shells;
   - remove direct globals from `workflow-panel.js`;
   - delete `extension-api.js`;
   - add the contract test;
   - apply the background runtime rules.
5. Move the files to `src/` and the tests to `test/` in one step, so test imports are rewritten only once:
   - replace `build-release.mjs` with `release.mjs`;
   - update coverage mapping and the hardcoded `lib/page.js` probe paths;
   - update `background.js:52` and `firefox-smoke.mjs:169`, which refer to the panel path;
   - add the `ainsep.mjs` shim;
   - update the docs.
6. Turn on the ESLint layer rules: warnings first, then gates for new code.
7. Decompose the controller, the background router and the panel `render`.

### Phase 1.5: behaviour fixes

Make each fix its own commit with its own tests, separate from the structural moves.

- Code-review finding 3: a dialog watch holds the debugger lease and blocks key, pointer and capture. Share the lease or session per tab.
- Code-review finding 1: the manual-action guard checks visible text as well as the accessible name.

### Phase 2: hands-on testing

Drive the dev builds in Playwright Chromium or Chrome for Testing, and in a separate Firefox. Use disposable profiles only (see `AGENTS.md`).

### Phase 3: fixes and gaps

- Code-review findings 4–6: stale socket recovery; the MCP client name shown in requests.
- `outputSchema` and `title` on tools.
- Firefox adapters:
  - Screenshot through `tabs.captureTab` with the existing masks. Use `el.openOrClosedShadowRoot` on Firefox, where `page.js:17,779` currently checks only `chrome.dom`, or every custom element gets over-masked. Then the screenshot-bound pointer.
  - PDF through `tabs.saveAsPDF`, which is not supported on macOS Firefox. Gate it by OS or skip it.
  - Diagnostics through `webRequest`, which needs a new manifest permission and a user-visible permission change.
- Shared additions: computed-style read, list and count assertions, element highlight, window resize.
- A richer accessibility snapshot with interactive-only and subtree scope.

## Conventions (to add to AGENTS.md)

1. **Layers.** Imports go `protocol ← core ← webext ← {chrome, firefox}` and `protocol ← companion`. Core and protocol never import a browser layer.
2. **Browser checks.** Only these may check which browser is running: `src/chrome`, `src/firefox`, `src/webext`, the manifest overlays, `companion/registration`, and the data in `protocol/capabilities.js`. Core never tests `platform === …`. It tests whether an optional port exists.
3. **Dependency injection.** Core factories take `(ports, options = {})`. Core never touches `chrome.*`, `browser.*` or `globalThis` directly. Timers and IDs come from injectable defaults in `options`.
4. **Composition roots.** Only the per-browser background and panel entries and the companion CLI may touch globals.
5. **Port language.** Ports use application language (`runInPage`, `frames`). Adapters translate vendor shapes and errors into stable errors.
6. **Adding a capability.** One change adds the protocol profile entry, the port member, the contract-test expectation and the README tool table.
7. **Injected page functions** live in `core/page/` or `chrome/visual/`. They are self-contained, never import, and use `(globalThis.browser ?? globalThis.chrome)`. They are exempt from size and global-usage rules.
8. **Background listeners** are registered synchronously at top level. Timers that must survive suspension use `alarms`.
9. **Size and complexity.**
   - A function over 50 lines is a lint warning and needs a justification or a split by responsibility in review.
   - A file over ~400 lines is a review prompt.
   - Cognitive complexity of 15 or less and nesting depth of 4 or less are gated on new or worsened code.
10. **Tests.** `test/unit/` mirrors `src/`, `test/contract/` holds the port contract, and `test/e2e/` runs built packages. Unit tests import `src/`, never `dist/`. Every measured file must reach 100% line, branch, function and statement coverage. The baseline requires 100% in both aggregate reports and forbids per-file floors. Each coverage-ignore directive requires a reason after ` -- ` in the same comment. The ignore count must match the baseline and can only shrink.
11. **Core text is browser-neutral** or uses `ports.label`.
12. **One version source:** the root `package.json`. Bump `bridgeVersion` on wire changes.
13. **No bundler, TypeScript, DI container or new runtime dependency** without a recorded decision.

## Risks

- **Extension ID.** An unpacked Chrome extension's ID follows its load path. Dev builds pin it with a `key`, and release builds strip it.
- **Hardcoded paths.** Launchers and MCP client configs hardcode `apps/chrome-native-host`. Keep the shim for one release and document re-registration.
- **Firefox has no `chrome.debugger`.** The contract test keeps capabilities and ports in sync.
- **Background suspension** on both browsers (see [Background runtime rules](#background-runtime-rules)).
- **Native messaging collisions** across browsers and profiles (see [Native messaging](#native-messaging)).
- **Coverage mapping.** Coverage must map `platform/` back to `src/<browser>`.

## Review amendments

These are the changes made after Gemini 4 Neon's review on 2026-12-02. Its verdict was approve with changes.

- **Corrected facts:**
  - The version appears in six places, and root `package.json` has none.
  - `downloads.js` is the Chrome offscreen worker. The core download logic is renamed `file-export.js`.
  - `workflow-panel.js` uses globals.
  - The controller already injects `now` and `newId`.
  - `panel.js` pulls `controller.js` and the visual modules into Firefox.
  - `visual-pointer.js` is Chrome-only.
  - `embedded.js` mixes background and injected code.
- **Ordering:** the `browser.js`/`exports.js` split now comes before ports. Tests move together with the source move. The release and coverage migration is assigned to step 5. The dialog and lease fix is moved out of the structural steps into Phase 1.5.
- **Added:** background suspension rules, native messaging collision fixes, dev and release builds (Chrome `key`), `panel.html` shells per browser, `src/package.json` in the portable ZIP, the shim entry resolution, the Firefox `openOrClosedShadowRoot` handling, the `saveAsPDF` macOS limit, and the `webRequest` permission.
- **Simplified:**
  - a shared `webext/` adapter instead of two duplicated port files;
  - `clock`/`ids` as optional defaults rather than ports;
  - one contract test instead of per-port three-way suites;
  - three test folders instead of eight;
  - layer rules in ESLint only, not duplicated in the build;
  - a shallow manifest merge.
- **Owner decision (2026-12-02, convention 8):** Keep the companion retry backoff (500/1500/3500 ms) and Firefox blob-URL revocation on in-memory timers. Alarms have a 30 s minimum, and these timers are short or self-healing.
- **Owner decision (2026-12-03, Phase 1.6 coverage):** Add `jsdom` as a devDependency so unit tests can run the panel and injected page code under a real DOM and count it toward the 100% per-file coverage rule. It is test-only, so it never ships in a browser package or the companion. The tests still stub layout APIs that jsdom does not implement, such as `getBoundingClientRect` geometry and `elementFromPoint`.
- **Phase 1.6 quality gates.** Run Knip as a blocking check for unused files, exports, dependencies and devDependencies. Test imports count as usage.
- **Phase 1.6 quality gates:** Run dependency-cruiser as a blocking CI gate for import layers, adapter boundaries, public entries, cycles, unresolved imports, and runtime imports of development dependencies. ESLint restricts runtime reads of `process.env` to the companion CLI.
- **Phase 1.6 why-comments:** Block pull requests that add regular expressions, literal delays, or magic numbers without a nearby comment explaining why they are needed. Compare JavaScript source under `src/` and `apps/` with the merge base so the gate applies to added lines. The lexer handles template literals line by line and can mistake regex-like or number-like text inside a multiline template for code.
- **Phase 1.6 quality gates.** Block raw errors and stack traces in console logging with ESLint and require each MCP tool to have a documented UI equivalent or reason in the parity list. Use TypeScript to check the existing JavaScript in `src` and `apps` without emitting files, and block CI when the JavaScript type check reports diagnostics.
- **Phase 1.6 pre-commit hook.** A plain `.githooks/pre-commit` script, enabled by `npm run prepare` setting `core.hooksPath`, runs Prettier and ESLint on staged files only. It adds no dependency, and CI remains the authority.
- **Owner decision (2026-12-28, type check and lint tools):** Use `tsrs` (the Rust TypeScript checker, pinned to 7.1.0-rc.2) for the JavaScript type check and Oxlint for linting, both as devDependencies. This replaces the TypeScript devDependency and `tsc` named above; `tsc` is never run. Rules Oxlint supports are enforced by Oxlint, in CI and in the pre-commit hook. ESLint keeps only the rules Oxlint does not cover and runs in CI. `eslint-plugin-sonarjs` still installs the `typescript` library for itself.

## tsrs mismatches

Record each case where `tsrs` is wrong where `tsc` was right: the `tsrs` version, the smallest code that shows it, what was expected, what happened and the workaround.

None found.
