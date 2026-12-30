# Phase 1 baseline

Captured from commit `4cfafda` with Node.js `24.2.0` and npm `11.19.0`.

- `chrome-manifest.json` and `firefox-manifest.json` hold the root manifests from the Chrome ZIP and Firefox XPI.
- `archive-files.json` lists the sorted file entries in each release archive. Later packaging steps are expected to change some paths.
- `checks.json` records the test totals, coverage percentages and counters, modules in each coverage report, and ESLint size warnings.
- `tool-catalogues.json` holds the full `platformTools('chrome')` and `platformTools('firefox')` results in their original order.

This is a one-time snapshot from the Phase 1 migration. The tests still compare the current packages with `archive-files.json`, after the changes listed in `test/archive-baseline.mjs`, and the current tool catalogues with `tool-catalogues.json`. Update the matching list when packaged files or tools change.

The browser smokes were not part of the capture. They run separately with disposable profiles: `npm run smoke:release` (Playwright's bundled Chromium or Chrome for Testing) and `npm run smoke:firefox` (a separate Firefox). Both passed at `4cfafda`.

The Firefox harness checks sidebar navigation, tab sharing, approval and decline, manual handoff, stale references, native reconnect with a fresh share, and Stop.
