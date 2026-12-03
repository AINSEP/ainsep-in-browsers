const sharedMoves = new Map([
  ['lib/tools.js', 'protocol/tools.js'],
  ['lib/profile.js', 'protocol/profile.js'],
  ['lib/tool-platform.js', 'protocol/capabilities.js'],
  ['lib/embedded.js', 'lib/frame-geometry.js'],
  ['lib/exports.js', 'lib/file-export.js'],
  ['lib/browser.js', 'webext/browser.js'],
  ['lib/tabs.js', 'webext/tabs.js'],
  ['panel.js', 'lib/panel-core.js'],
]);

const sharedAdditions = [
  'lib/background-core.js',
  'lib/frame-chain.js',
  'lib/panel-router.js',
  'lib/ports.js',
  'lib/urls.js',
  'protocol/limits.js',
  'webext/channels.js',
  'webext/downloads.js',
  'webext/events.js',
  'webext/ports.js',
];

const chromeChanges = {
  moves: new Map([
    ['background.js', 'chrome/background.js'],
    ['panel.html', 'chrome/panel.html'],
    ['lib/downloads.js', 'chrome/downloads.js'],
  ]),
  removals: new Set(['background.html', 'lib/extension-api.js']),
  additions: ['chrome/panel.js', 'chrome/ports.js', 'chrome/exports.js'],
};

const firefoxChanges = {
  moves: new Map([
    ['background.html', 'firefox/background.html'],
    ['background.js', 'firefox/background.js'],
    ['panel.html', 'firefox/panel.html'],
  ]),
  removals: new Set([
    'lib/capture.js',
    'lib/debugger-lease.js',
    'lib/diagnostics.js',
    'lib/dialogs.js',
    'lib/downloads.html',
    'lib/downloads.js',
    'lib/extension-api.js',
    'lib/gif.js',
    'lib/interactions.js',
    'lib/visual-overlays.js',
    'lib/visual-panel.js',
    'lib/visual-pointer.js',
    'lib/visual-recording.js',
  ]),
  additions: ['firefox/panel.js', 'firefox/ports.js', 'firefox/exports.js'],
};

function updateBrowserPaths(files, { moves, removals, additions }) {
  return [
    ...files.filter((file) => !removals.has(file)).map((file) => moves.get(file) ?? sharedMoves.get(file) ?? file),
    ...sharedAdditions,
    ...additions,
  ];
}

export function expectedBrowserFiles(files, browser) {
  return updateBrowserPaths(files, browser === 'chrome' ? chromeChanges : firefoxChanges).sort();
}

export function expectedArchiveFiles(name, files) {
  if (name.endsWith('-chrome.zip')) return expectedBrowserFiles(files, 'chrome');
  if (name.endsWith('-firefox.xpi')) return expectedBrowserFiles(files, 'firefox');
  if (!name.endsWith('-portable.zip')) return files;
  const prefixes = { chrome: 'apps/chrome-extension/', firefox: 'apps/firefox-extension/' };
  const other = files.filter((file) => !Object.values(prefixes).some((prefix) => file.startsWith(prefix)));
  for (const [browser, prefix] of Object.entries(prefixes)) {
    const extensionFiles = files.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length));
    other.push(...expectedBrowserFiles(extensionFiles, browser).map((file) => prefix + file));
  }
  return other.sort();
}
