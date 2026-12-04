# AINSEP in Browsers

AINSEP brings a browser assistant to Chrome and Mozilla Firefox. The extension can work with a configured model from the sidebar or share its browser tools with a local MCP client. Tab ownership, site access, and action approvals apply to both paths.

## Install in Chrome

From a source checkout, run `npm ci` and `npm run build:dev` before loading either browser package.

1. Open `chrome://extensions` and enable Developer mode.
2. Choose **Load unpacked** and select `dist/chrome` from a checkout or `apps/chrome-extension` from the extracted portable ZIP.
3. Open an HTTP or HTTPS page, open Ainsep from the Chrome toolbar, and share the tab.
4. Open the toolbar action. **Chat** opens first. The key icon configures a model and API key, and **Settings → External agents** connects the local companion.

The [extension guide](docs/extension.md) describes the sidebar, browser actions, and workflows. The [companion guide](docs/companion.md) covers connecting DoItForMe, Claude Code, Codex, and other local MCP clients. On macOS and Linux, the companion uses Node.js 22 or later.

## Install temporarily in Firefox

Use Firefox 153 or later. Open `about:debugging#/runtime/this-firefox` and choose **Load Temporary Add-on**. Select `dist/firefox/manifest.json` from a checkout, the Firefox XPI from `dist/release/`, or `apps/firefox-extension/manifest.json` from the extracted ZIP. Open the AINSEP toolbar action to show the Firefox sidebar.

Firefox supports tab sharing, snapshots, reference-based DOM actions, and the local companion. Its MCP tool list reflects the tools the Firefox build supports. For a separate Firefox connection, follow the [Firefox companion registration](docs/companion.md#register-for-mozilla-firefox).

## Use another local AI client

The [AINSEP agent plugin](agent-plugin/README.md) gives agents the workflow for discovering browser tools, sharing a tab, handling approvals, and verifying actions. Use it alongside the local MCP connection. The same skill is available as a Codex or Claude Code plugin, a DoItForMe Agent Plugin ZIP, and a portable Agent Skill.

Set up the companion first. In each client, use the absolute path to your Node.js executable and keep the path to `ainsep.mjs` as a single argument. The path can contain spaces.

- **DoItForMe** — Add Ainsep in **Integrations → External MCP** as a Stdio server, grant its tools, then select Claude Code or Codex. See the [companion guide](docs/companion.md).
- **Codex or Claude Code** — Use the `mcp add` command in the [companion guide](docs/companion.md).
- **OpenCode** — Put the following entry under `mcp` in OpenCode V1 or under `mcp.servers` in OpenCode V2. For V2, also add `"protocol": "legacy"` inside the `ainsep` entry. [V1 documentation](https://opencode.ai/v1/docs/mcp-servers/) · [V2 documentation](https://opencode.ai/docs/mcp-servers/)
- **Google Antigravity CLI** — Register the local command with `agy mcp add`, then use it with your chosen Gemini model. [Antigravity MCP documentation](https://antigravity.google/docs/mcp)

```json
{
  "ainsep": {
    "type": "local",
    "command": ["/absolute/path/to/node", "/absolute/path/to/ainsep-in-browsers/src/companion/ainsep.mjs", "mcp"]
  }
}
```

```sh
agy mcp add ainsep -- /absolute/path/to/node "/absolute/path/to/ainsep-in-browsers/src/companion/ainsep.mjs" mcp
```

In **Settings → External agents**, choose **Connect companion**, then ask your agent to request a tab. Review the requested tab in the sidebar and share it when prompted. Each agent session receives its own tab grant.
For Firefox, add `"--browser", "firefox"` after `"mcp"` in the client arguments.

## Build and verify from source

- `npm test` runs the controller, provider, and MCP tests.
- After `npm ci`, `npm run test:coverage` measures the shipped JavaScript and release builder and writes coverage reports under `dist/coverage/`. `npm run test:coverage:check` requires every measured file to reach 100% line, branch, function and statement coverage. The baseline requires 100% in both aggregate reports and forbids per-file floors. Each coverage-ignore directive requires a reason after ` -- ` in the same comment. The ignore count must match the baseline and can only shrink. `npm run test:coverage:chrome` also collects a report from the Chromium smoke test.
- `npm run smoke` checks the extension and companion in an isolated Playwright Chromium or Chrome for Testing profile against local fixtures. Set `AINSEP_CHROME` to the browser binary.
- `npm run lint` runs ESLint. Functions over 50 lines (blank lines and comments excluded) are warnings, except injected page functions and tests. Cognitive complexity over 15 and nesting deeper than 4 fail on new code; earlier violations are recorded in `eslint-suppressions.json`, and `npm run lint:prune` drops entries once they are fixed.
- `npm run format` and `npm run format:check` apply Prettier to new files. Files listed in `.prettierignore` predate the formatter and are not reformatted in bulk.
- `npm run lint:firefox` builds the release, which runs `web-ext lint` on the staged Firefox add-on before packaging the XPI. `node scripts/lint-firefox.mjs` lints an already built XPI. Errors fail; warnings list Chrome-only APIs that shared code still references.
- CI (`.github/workflows/ci.yml`) runs `npm test`, the coverage ratchet, the three linters, and `npm run smoke:release` in headless Chrome for Testing on Node 22.
- After `npm ci`, `npm run build` uses the system `zip` and `unzip` commands to produce a Chrome extension ZIP, Firefox XPI, DoItForMe Agent Plugin ZIP, and portable ZIP containing both extensions, the companion, and the agent plugin sources. It checks the package imports and runs `web-ext lint` on the staged Firefox add-on before it writes the archives and their checksums to `dist/release/`.
- From a source checkout, run `npm ci` and `npm run build:dev` to build unpacked packages in `dist/chrome` and `dist/firefox`. Add `-- --watch` to rebuild on source changes. To build one browser, run `node scripts/build.mjs --browser chrome --mode dev` or use `firefox` for the browser.
- `npm run smoke:release` builds the archives and tests the extracted extension and companion before writing them to `dist/release/`.
- `npm run smoke:firefox` builds and exercises the temporary Firefox add-on and its native companion with a loopback fixture. Set `AINSEP_FIREFOX` if Firefox is installed outside the standard macOS app location. Set `AINSEP_GECKODRIVER` to test through geckodriver.
- `node test/e2e/headed-demo.mjs dist/release/ainsep-in-browsers-0.6.0-portable.zip` runs the visible macOS Chromium demo in a temporary profile.

The Chromium checks use Playwright's bundled browser from its cache. `AINSEP_CHROME` can point to that executable or a separate Chrome for Testing build. Use a disposable test profile for hand-checks and reserve the regular Chrome app and profile for personal browsing.

The agent scenario suite drives the packaged extensions through MCP and the native companion against local fixtures. It covers opening a page for the agent and acting on it, typing, scrolling, navigation and history, stale references, sensitive-field masking, and screenshot geometry at DPR 1 and 2 where supported. CI runs the scenarios headless and adds a pass, fail, or skip table to the job summary. After `npm ci` and `node scripts/release.mjs`, set `PORTABLE_ZIP` to the built archive and run either command with paths to the test browser binaries.

```sh
AINSEP_CHROME=/path/to/chrome-for-testing node test/e2e/scenarios/run.mjs "$PORTABLE_ZIP" --browser chrome --dpr 1,2
AINSEP_FIREFOX=/path/to/firefox AINSEP_GECKODRIVER=/path/to/geckodriver node test/e2e/scenarios/run.mjs "$PORTABLE_ZIP" --browser firefox --dpr 1,2
```

The runner writes JSON and Markdown reports and tails of failed runs under `dist/scenarios/<browser>/`. Use `--out <dir>` to change that location or `--only <id,id>` to select scenarios.

The portable ZIP contains the unpacked packages under `apps/chrome-extension/` and `apps/firefox-extension/`, the CLI and its protocol under `src/`, and the documentation and agent plugin sources. Extract it first and follow the local install steps above.

If you previously installed from `apps/chrome-native-host/ainsep.mjs`, re-run `install` from `src/companion/ainsep.mjs` and update your MCP client configuration. The old entry keeps existing launchers working for one release.

The 0.6.0 Firefox package was tested in installed Firefox 161 with the native MCP companion. The run verified exact-document reads, approval-gated page changes, structured extraction, handoff and resume, stale-reference rejection after reload, and Stop.

The unpacked 0.6.0 Chrome build was tested in a regular Chrome 158 profile with the native MCP companion. A local MCP client discovered 32 tools, requested and shared a loopback fixture, read its button, and verified that Chrome delivered a trusted click only after sidebar approval. The client released the tab. The first share request appeared after reopening the sidebar once.

## Capabilities compared with the other tools

The comparison uses the installed Claude in Chrome 1.0.109 bundle and the versions in DoItForMe's `docs/research/browser-extensions-how-they-work.md`. The Browser MCP checkout reviewed was revision `a51ddc4`. [Claude Code Chrome guide](https://code.claude.com/docs/en/chrome#capabilities) · [Browser MCP](https://github.com/BrowserMCP/mcp)

The [feature-by-feature audit](docs/parity.md) records the tools compared, the coverage in each browser, and the remaining gaps.

| Capability | AINSEP in Browsers |
| --- | --- |
| Standalone sidebar and local AI clients | Anthropic, Gemini, and OpenAI-compatible sidebar adapters. The companion declares typed MCP tools for each browser. |
| Page inspection | Bounded snapshots, search, waits, structured extraction, and assertions. Open shadow roots are inspectable. The sidebar can separately share an active cross-origin frame with the tab's owner. |
| Browser actions | Click, type, key, select, check, form preflight, scroll, navigation, history, tab groups, and manual handoff. Controls whose accessible name or visible caption calls for a manual step, such as payment or granting access, require direct user interaction. Chrome can submit approved native input against a current ref or an approved screenshot and handle JavaScript dialogs. |
| Multiple sites and profiles | A session can own tabs the user shares from multiple sites. Crossing to a different origin requires a fresh grant. Named companion profiles give separate Chrome profiles independent local MCP endpoints. |
| Screenshots and recordings | Masked viewport and regional screenshots with a share preview. The sidebar exports WebM and GIF clips with optional pointer, click-time and caption overlays. Clips can follow navigation on the same shared site. Agent-controlled recording and cross-site clips remain gaps. |
| Downloads and diagnostics | Approved same-origin file downloads save to the browser's downloads in Chrome and Firefox. Approved PDFs save to Chrome. Diagnostics report counts and categories, with optional event timing, HTTP status and source positions. Browser MCP also exposes log text and request content. |
| Workflows | Typed batches stop at a failed step or navigation. Recorded workflows replay with approvals. Scheduled page checks are read-only. |
| Developer tooling | AINSEP exposes aggregate browser timing and resource categories. Chrome DevTools MCP also provides performance traces, emulation, and profiling. [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) |

The browser smoke uses Chrome for Testing and a local fixture, a mock sidebar model, and a local MCP client. Signed-in production sites and live vendor clients require separate verification. See the [extension guide](docs/extension.md) for the tool list and current scope.
