# Phase 1 baseline

Captured from commit `4cfafda` with Node.js `24.2.0` and npm `11.19.0`.

- `chrome-manifest.json` and `firefox-manifest.json` hold the root manifests from the Chrome ZIP and Firefox XPI.
- `archive-files.json` lists the sorted file entries in each release archive. Later packaging steps are expected to change some paths.
- `checks.json` records the test totals, coverage percentages and counters, modules in each coverage report, and ESLint size warnings.
- `tool-catalogues.json` holds the full `platformTools('chrome')` and `platformTools('firefox')` results in their original order.

Regenerate the fixtures from the repository root with these commands.

```sh
npm ci
node scripts/capture-baseline.mjs
```

The script runs `node scripts/build-release.mjs`, `NODE_OPTIONS=--test-reporter=tap npm run test:coverage:check`, and `npm run lint --silent -- --format json`. It formats the fixtures with the repository's Prettier settings.

The browser smokes are not part of this capture. Run them separately with disposable profiles: `npm run smoke:release` (Playwright's bundled Chromium or Chrome for Testing) and `npm run smoke:firefox` (a separate Firefox). Both passed at `4cfafda`.

The Firefox harness checks sidebar navigation, tab sharing, approval and decline, manual handoff, stale references, native reconnect with a fresh share, and Stop.
