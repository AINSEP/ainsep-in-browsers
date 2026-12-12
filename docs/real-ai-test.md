# Manual real AI fixture

This smoke test asks OpenCode and SubQ Savant 1.4 to drive the packaged AINSEP companion through MCP in headless Chrome for Testing. It adapts the existing `open-and-click` case. The model must read a fresh nonce from the page, type it into the fixture, and cause one trusted click. The runner checks the resulting input and reversed nonce through Chrome DevTools and checks the four tool calls recorded by the MCP proxy. The model’s summary has no bearing on the verdict.

This covers one point-in-time run against one benign page in headless Chrome for Testing. It provides no adversarial or prompt-injection proof. The external model and service can change or be unavailable, so this test cannot gate PRs.

## Run locally

Build a portable ZIP with `npm run build`. Use Node.js 22 or later, a separate Chrome for Testing executable, and the [OpenCode 1.19.6 release](https://github.com/anomalyco/opencode/releases/tag/v1.19.6). Set these variables in your shell.

- `SUBQ_API_KEY` is your SubQ credential. Load it through your usual secret mechanism.
- `AINSEP_CHROME` and `AINSEP_REAL_AI_OPENCODE` are absolute paths to the Chrome for Testing and OpenCode executables.
- `AINSEP_REAL_AI_LOCK_CMD` is the absolute path to the executable that holds your shared machine-wide SubQ lock. It takes no arguments. It acquires the shared lock with stale-owner recovery, writes exactly `LOCKED\n` to stdout, then holds the lock until stdin closes. It releases on EOF, SIGINT, or SIGTERM. If your shared helper has a different CLI, point this variable at a local adapter for that helper.

```sh
AINSEP_REAL_AI=1 npm run test:real-ai -- dist/release/ainsep-in-browsers-0.7.0-portable.zip
```

Add `--receipt /absolute/path/to/new-receipt.json` to keep a redacted receipt with the status, requested and provider-reported model IDs, and tool calls. By default the run directory is removed and only the status and any redacted diagnostic are printed. The npm command exits quietly unless `AINSEP_REAL_AI=1`. The model has five turns, a 1,024-token output cap per turn, and no retries. Policy violations, rate limits, and empty responses abort the run with distinct statuses.
