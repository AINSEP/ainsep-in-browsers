import { sidebarLanguages } from '../src/core/sidebar-language.js';

const sharedMoves = new Map([
  ['background.js', 'platform/background.js'],
  ['icons/128.png', 'core/icons/128.png'],
  ['icons/16.png', 'core/icons/16.png'],
  ['icons/32.png', 'core/icons/32.png'],
  ['lib/browser-deadline.js', 'core/browser-deadline.js'],
  ['lib/browser.js', 'webext/browser.js'],
  ['lib/controller.js', 'core/controller/index.js'],
  ['lib/embedded.js', 'core/page/frame-geometry.js'],
  ['lib/exports.js', 'core/file-export.js'],
  ['lib/native-companion.js', 'core/native-companion.js'],
  ['lib/page.js', 'core/page/page.js'],
  ['lib/profile.js', 'protocol/profile.js'],
  ['lib/providers.js', 'core/providers.js'],
  ['lib/scoped-document.js', 'core/scoped-document.js'],
  ['lib/tabs.js', 'webext/tabs.js'],
  ['lib/tool-platform.js', 'protocol/capabilities.js'],
  ['lib/tools.js', 'protocol/tools.js'],
  ['lib/workflow-panel.js', 'core/panel/workflow-panel.js'],
  ['lib/workflows.js', 'core/workflows.js'],
  ['panel.css', 'core/panel/panel.css'],
  ['panel.html', 'platform/panel.html'],
  ['panel.js', 'core/panel/panel-core.js'],
]);

// The protocol sources ship in both extensions and with the portable companion.
const protocolAdditions = [
  'protocol/action-fields.js',
  'protocol/browser-tool-definitions.js',
  'protocol/input-tool-definitions.js',
  'protocol/developer-events.js',
  'protocol/efforts.js',
  'protocol/page-tool-definitions.js',
  'protocol/schema-overrides.js',
  'protocol/session-tool-definitions.js',
  'protocol/tool-arguments.js',
  'protocol/tool-checks.js',
  'protocol/tool-profiles.js',
  'protocol/tool-schemas.js',
];

const sharedAdditions = [
  'platform/exports.js',
  'platform/panel.js',
  'platform/ports.js',
  // Added after the Phase 1 baseline: shared developer tool buffers and page functions.
  'core/activity-log.js',
  'core/console-feed.js',
  'core/agent-chat.js',
  'core/native-rollback.js',
  'core/page-sharing.js',
  'core/page/context-pointer.js',
  // Added so a private tab reads and saves files with its own session.
  'core/page/tab-file.js',
  'webext/private-tabs.js',
  'core/bounded-text.js',
  'core/network-details.js',
  'core/network-records.js',
  'core/network-routes.js',
  'core/har.js',
  // Added for frames without a web address of their own.
  'core/frame-site.js',
  'core/page/evaluate.js',
  // Added for large uploads, which reach the page in pieces.
  'core/page/file-pieces.js',
  'core/background.js',
  'core/controller/action-changes.js',
  'core/controller/actions.js',
  'core/controller/agent-glow.js',
  'core/controller/agent-steps.js',
  // Added so the sidebar names every tool in the user's language.
  'core/tool-steps.js',
  // Added for downloads that a page starts from a click.
  'core/controller/click-downloads.js',
  'core/started-download.js',
  'core/controller/click-navigation.js',
  'core/controller/approvals.js',
  'core/controller/collect.js',
  'core/controller/composite.js',
  'core/controller/calendar.js',
  'core/controller/dates.js',
  'core/controller/pick.js',
  'core/controller/developer-interruptions.js',
  'core/controller/devtools.js',
  'core/controller/emulation-tools.js',
  'core/controller/storage-tools.js',
  'core/controller/performance-tools.js',
  'core/controller/webauthn-tools.js',
  'core/page/performance.js',
  'core/page/service-worker.js',
  'core/performance-summary.js',
  'webext/performance.js',
  'core/page/site-storage.js',
  'webext/site-storage.js',
  'webext/library.js',
  'core/controller/logpoint-tools.js',
  'core/controller/network-tools.js',
  'core/controller/dialog-watches.js',
  'core/controller/dispatch.js',
  // Added for incremental page tree reads.
  'core/controller/tree-diff.js',
  'core/controller/handoff.js',
  'core/controller/input-tools.js',
  'core/controller/pointer-session.js',
  'core/controller/type-and-enter.js',
  'core/controller/download-watches.js',
  // Added for tool calls that reach into embedded frames, queue per tab, and record workflow steps.
  'core/controller/embedded-frames.js',
  'core/controller/tab-turns.js',
  'core/controller/workflow-step.js',
  // Added for streamed model replies.
  'core/model-stream.js',
  'core/controller/evaluation-results.js',
  'core/controller/highlight.js',
  'core/controller/dismiss.js',
  'core/controller/page-requests.js',
  'core/controller/screenshot-files.js',
  'core/controller/screenshot-changes.js',
  'core/image-diff.js',
  'webext/image-diff.js',
  'core/page/page-request.js',
  'webext/document-operation.js',
  'core/dismiss-phrases.js',
  'webext/page-operation.js',
  'webext/evaluate-element.js',
  'core/controller/load-failures.js',
  'core/controller/leaving.js',
  'core/controller/native-tools.js',
  // Added for the page text and window resize tools.
  'core/controller/page-tools.js',
  // Added for page text as Markdown.
  'core/controller/page-markdown.js',
  'core/controller/page-picture.js',
  'core/markdown.js',
  // Added for the text of PDF files.
  'core/controller/page-pdf.js',
  'core/pdf/content.js',
  'core/pdf/encryption.js',
  'core/pdf/file.js',
  'core/pdf/fonts.js',
  'core/pdf/glyphs.js',
  'core/pdf/streams.js',
  'core/pdf/syntax.js',
  'core/pdf/text.js',
  'core/pdf/work.js',
  'webext/inflate.js',
  'webext/trusted-area.js',
  'core/controller/open-tabs.js',
  'core/controller/popups.js',
  'core/controller/reads.js',
  // Holds the outline cursor, split out of reads.js.
  'core/controller/snapshot.js',
  'core/outline-pages.js',
  'core/controller/scopes.js',
  'core/controller/selectors.js',
  'core/controller/sessions.js',
  // Added for continuing a session after its client restarts.
  'core/controller/session-keys.js',
  'core/controller/sites.js',
  'core/controller/tab-features.js',
  'core/controller/sleeping-tabs.js',
  'core/controller/page-load.js',
  // Added for opening several pages in one call.
  'core/controller/open-pages.js',
  // Added for text searches across frames.
  'core/controller/text-probe.js',
  // Added for uploads from local paths and screenshots.
  'core/controller/upload-sources.js',
  // Added for reusable file artifacts.
  'core/controller/artifacts.js',
  // Added for reading and writing the clipboard.
  'core/controller/clipboard.js',
  // Added for the accessibility tree read.
  'core/controller/tree.js',
  'core/page/engine-tree.js',
  'core/frame-chain.js',
  // Added after the Phase 1 baseline: Chrome's extensions page uses a 48 px icon.
  'core/icons/48.png',
  // Phase 1.6 split the sidebar rendering out of panel-core.js.
  'core/panel/header-tooltip.js',
  'core/panel/panel-agents.js',
  'core/panel/panel-render.js',
  'core/panel/panel-navigation.js',
  'core/panel/panel-notices.js',
  'core/panel/panel-transcript.js',
  'core/panel/panel-tab-tools.js',
  'core/panel/shortcut-editor.js',
  'core/shortcuts.js',
  'core/task-history.js',
  // The background owns sidebar runs and restores their tab grants from session storage.
  'core/sidebar-tasks.js',
  'core/controller/sidebar-session.js',
  'core/page/page-metrics.js',
  'core/page/operations.js',
  'core/page/agent-glow.js',
  'core/page/visibility.js',
  'core/page/user-activation.js',
  'core/panel-router.js',
  'core/native-retry.js',
  'core/native-uploads.js',
  // Shared by the native bridge and sidebar connection controls.
  'core/agent-stop.js',
  // Added for reading and changing settings from an agent.
  'core/settings.js',
  'core/native-profile.js',
  'core/native-sessions.js',
  // Saved model keys: entry storage and the requests to the companion's Keychain.
  'core/model-keys.js',
  'core/model-request.js',
  'core/history-trim.js',
  'core/native-secrets.js',
  'core/reply-effect.js',
  'core/ports.js',
  'core/urls.js',
  'protocol/keyboard.js',
  'protocol/limits.js',
  'protocol/targets.js',
  'protocol/replies.js',
  'protocol/errors.js',
  ...protocolAdditions,
  'webext/channels.js',
  'webext/downloads.js',
  'webext/events.js',
  'webext/load-failures.js',
  'webext/ports.js',
  'webext/tab-groups.js',
  // Added for Firefox screenshots and synthetic input: the code both browsers share.
  'webext/capture.js',
  'webext/held-press.js',
  'webext/key-presses.js',
  // Added for desktop alerts about a waiting or finished task.
  'core/alerts.js',
  'core/controller/finish-task.js',
  'core/controller/generated-files.js',
  'webext/notifications.js',
  'webext/share-menu.js',
  ...sidebarLanguages.map(({ tag }) => `core/locales/${tag}.json`),
  'core/sidebar-language.js',
  'core/sidebar-settings.js',
  'core/sidebar-check-copy.js',
  'core/panel/icons.svg',
  'core/panel/panel-copy.js',
  'core/panel/panel-focus.js',
  'core/panel/panel-icons.js',
  'core/panel/panel-preferences.js',
  'core/panel/panel-status-copy.js',
  'core/panel/panel-keys.js',
  'core/panel/panel-model-picker.js',
];

const chromeChanges = {
  moves: new Map([
    ['lib/capture.js', 'platform/capture.js'],
    ['lib/debugger-lease.js', 'platform/debugger-lease.js'],
    ['lib/diagnostics.js', 'platform/diagnostics.js'],
    ['lib/dialogs.js', 'platform/dialogs.js'],
    ['lib/downloads.html', 'platform/offscreen/downloads.html'],
    ['lib/downloads.js', 'platform/offscreen/downloads.js'],
    ['lib/gif.js', 'platform/visual/gif.js'],
    ['lib/interactions.js', 'platform/interactions.js'],
    ['lib/visual-overlays.js', 'platform/visual/visual-overlays.js'],
    ['lib/visual-panel.js', 'platform/visual/visual-panel.js'],
    ['lib/visual-pointer.js', 'platform/visual/visual-pointer.js'],
    ['lib/visual-recording.js', 'platform/visual/visual-recording.js'],
  ]),
  removals: new Set(['background.html', 'lib/extension-api.js']),
  // Added after the Phase 1 baseline: JavaScript, console and network tools, and ref-free keyboard and wheel input.
  additions: [
    'platform/clipboard.js',
    'platform/console-values.js',
    'platform/debugger-domains.js',
    'platform/debugger-targets.js',
    'platform/accessibility-nodes.js',
    'platform/accessibility-tree.js',
    'platform/evaluate.js',
    'platform/emulation.js',
    'platform/performance-trace.js',
    'platform/virtual-authenticators.js',
    'platform/file-chooser.js',
    'platform/page-log.js',
    'platform/logpoints.js',
    'platform/service-worker-log.js',
    'platform/network-details.js',
    'platform/network-events.js',
    'platform/network-routes.js',
    'platform/input-common.js',
    'platform/pointer-hold.js',
    'platform/keyboard-input.js',
    'platform/wheel-input.js',
    'platform/hidden-page.js',
    'platform/offscreen/clip-encoder.js',
    'platform/offscreen/clipboard.js',
    'platform/offscreen/document.js',
    'platform/offscreen/model-request.js',
    'platform/visual/agent-recording.js',
    'platform/visual/recording-files.js',
  ],
};

const firefoxChanges = {
  moves: new Map([['background.html', 'platform/background.html']]),
  // Added after the Phase 1 baseline: JavaScript, console and network tools without a debugger.
  additions: [
    'platform/page-activity.js',
    'platform/model-request.js',
    'platform/request-log.js',
    'platform/network-details.js',
    'platform/run-script.js',
    // Firefox screenshots and synthetic pointer and keyboard input.
    'platform/capture.js',
    'platform/interactions.js',
    // Page functions that only the Firefox adapters import.
    'core/page/console-hook.js',
    'core/page/synthetic-input.js',
  ],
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
};

function updateBrowserPaths(files, { moves, removals, additions = [] }) {
  return [
    ...files.filter((file) => !removals.has(file)).map((file) => moves.get(file) ?? sharedMoves.get(file) ?? file),
    ...sharedAdditions,
    ...additions,
  ];
}

export function expectedBrowserFiles(files, browser) {
  return updateBrowserPaths(files, browser === 'chrome' ? chromeChanges : firefoxChanges).sort();
}

const portableMoves = new Map([
  ['apps/chrome-native-host/companion.mjs', 'src/companion/companion.mjs'],
  ['apps/chrome-native-host/install.mjs', 'src/companion/install.mjs'],
  ['apps/chrome-native-host/mcp.mjs', 'src/companion/mcp.mjs'],
  ['apps/chrome-native-host/targets.mjs', 'src/companion/registration/targets.mjs'],
  ['apps/chrome-native-host/wire.mjs', 'src/companion/wire.mjs'],
]);

const agentPluginAdditions = ['launch-mcp.mjs', 'mcp.json'];

const portableAdditions = [
  // Keep the version source beside the portable companion and package only the plugin's launcher and config.
  'package.json',
  'src/companion/registration/discovery.mjs',
  // The portable CLI uses the same installer and bootstrap as the tagged archive.
  'src/companion/registration/runtime.mjs',
  'src/companion/self-install.mjs',
  'agent-plugin/ainsep-browser/.mcp.json',
  ...agentPluginAdditions.map((file) => `agent-plugin/ainsep-browser/${file}`),
  'docs/companion.md',
  'docs/extension.md',
  'src/package.json',
  'src/companion/ainsep.mjs',
  'src/companion/upload.mjs',
  'src/companion/browser-discovery.mjs',
  'src/companion/version-mismatch.mjs',
  'src/companion/developer-events.mjs',
  'src/companion/keychain.mjs',
  'src/companion/registration/socket-path.mjs',
  'src/protocol/capabilities.js',
  'src/protocol/errors.js',
  'src/protocol/keyboard.js',
  'src/protocol/limits.js',
  'src/protocol/targets.js',
  'src/protocol/profile.js',
  'src/protocol/replies.js',
  'src/protocol/tools.js',
  ...protocolAdditions.map((file) => `src/${file}`),
];

export function expectedArchiveFiles(name, files) {
  if (name.endsWith('-chrome.zip')) return expectedBrowserFiles(files, 'chrome');
  if (name.endsWith('-firefox.xpi')) return expectedBrowserFiles(files, 'firefox');
  if (name.endsWith('-agent-plugin.zip')) return [...files, ...agentPluginAdditions].sort();
  if (!name.endsWith('-portable.zip')) return files;
  const prefixes = { chrome: 'apps/chrome-extension/', firefox: 'apps/firefox-extension/' };
  // The capability audit stays in the repository; the shipped README links to it there.
  const other = files
    .filter((file) => file !== 'docs/parity.md')
    .filter((file) => !Object.values(prefixes).some((prefix) => file.startsWith(prefix)))
    .map((file) => portableMoves.get(file) ?? file);
  const extensionDocs = new Set(['README.md', 'package.json']);
  for (const [browser, prefix] of Object.entries(prefixes)) {
    const extensionFiles = files
      .filter((file) => file.startsWith(prefix))
      .map((file) => file.slice(prefix.length))
      .filter((file) => !extensionDocs.has(file));
    other.push(...expectedBrowserFiles(extensionFiles, browser).map((file) => prefix + file));
  }
  return [...other, ...portableAdditions].sort();
}
