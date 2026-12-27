// Keep these import directions in sync with architecture/layer-imports in scripts/eslint/architecture.mjs.
const browserLayers = {
  protocol: ['protocol'],
  core: ['core', 'protocol'],
  webext: ['webext', 'core', 'protocol'],
  chrome: ['chrome', 'webext', 'core', 'protocol'],
  firefox: ['firefox', 'webext', 'core', 'protocol'],
};

const browserFamilies = ['chrome', 'firefox'];
const sharedAdapterImporters = [
  '^src/webext/',
  '^src/(?:chrome|firefox)/(?:background|panel)[.]js$',
  '^src/chrome/offscreen/downloads[.]js$',
];
const sharedPorts = '^src/webext/ports[.]js$';
const sharedBrowser = '^src/webext/browser[.]js$';
const sharedDownloads = '^src/webext/downloads[.]js$';
const sharedPrivateTabs = '^src/webext/private-tabs[.]js$';
const sharedCapture = '^src/webext/capture[.]js$';
const sharedKeys = '^src/webext/key-presses[.]js$';
const sharedHold = '^src/webext/held-press[.]js$';
const companionEntry = '^src/companion/ainsep[.]mjs$';
const controller = '^src/core/controller/';

export default {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Keep module dependencies acyclic.',
      from: {},
      to: { circular: true },
    },
    ...Object.entries(browserLayers).map(([layer, allowed]) => ({
      name: `${layer}-layer-imports`,
      severity: 'error',
      comment: `Keep ${layer} dependencies within the permitted source layers.`,
      from: { path: `^src/${layer}/` },
      to: { pathNot: `^src/(?:${allowed.join('|')})/`, couldNotResolve: false },
    })),
    {
      name: 'companion-layer-imports',
      severity: 'error',
      comment: 'Keep local companion imports in the companion and protocol layers while allowing Node dependencies.',
      from: { path: '^src/companion/' },
      to: {
        pathNot: '^src/(?:companion|protocol)/',
        dependencyTypesNot: ['core', 'npm', 'npm-dev', 'npm-optional', 'npm-peer', 'npm-no-pkg', 'npm-unknown'],
        couldNotResolve: false,
      },
    },
    ...browserFamilies.map((browser) => ({
      name: `${browser}-adapters-stay-in-family`,
      severity: 'error',
      comment: `Keep ${browser} adapters within their browser family, including its entry points.`,
      from: { pathNot: `^src/${browser}/` },
      to: { path: `^src/${browser}/` },
    })),
    {
      name: 'webext-internals-stay-in-composition',
      severity: 'error',
      comment: 'Keep shared adapter internals within WebExtension code and browser entry points.',
      from: { pathNot: sharedAdapterImporters },
      to: {
        path: '^src/webext/',
        pathNot: [
          sharedPorts,
          sharedBrowser,
          sharedDownloads,
          sharedCapture,
          sharedKeys,
          sharedHold,
          sharedPrivateTabs,
        ],
      },
    },
    {
      name: 'webext-ports-stay-in-composition',
      severity: 'error',
      comment: 'Chrome and Firefox delegate shared port assembly to their own ports modules.',
      from: { pathNot: [...sharedAdapterImporters, '^src/(?:chrome|firefox)/ports[.]js$'] },
      to: { path: sharedPorts },
    },
    {
      name: 'webext-browser-stays-in-composition',
      severity: 'error',
      comment: 'Chrome port assembly also uses the shared document injection helper for the visual pointer.',
      from: { pathNot: [...sharedAdapterImporters, '^src/chrome/ports[.]js$'] },
      to: { path: sharedBrowser },
    },
    {
      name: 'webext-downloads-stay-in-composition',
      severity: 'error',
      comment: 'Each browser exports adapter assembles its file exports with the shared download port.',
      from: { pathNot: [...sharedAdapterImporters, '^src/(?:chrome|firefox)/exports[.]js$'] },
      to: { path: sharedDownloads },
    },
    {
      name: 'webext-capture-stays-in-capture-adapters',
      severity: 'error',
      comment: 'Each browser capture adapter renders its pixels with the shared mask and image pipeline.',
      from: { pathNot: [...sharedAdapterImporters, '^src/(?:chrome|firefox)/capture[.]js$'] },
      to: { path: sharedCapture },
    },
    {
      name: 'webext-keys-stay-in-keyboard-adapters',
      severity: 'error',
      comment: 'The Chrome and Firefox keyboard adapters parse key names with the shared table.',
      from: { pathNot: [...sharedAdapterImporters, '^src/(?:chrome/keyboard-input|firefox/interactions)[.]js$'] },
      to: { path: sharedKeys },
    },
    {
      name: 'webext-hold-stays-in-pointer-adapters',
      severity: 'error',
      comment: 'The Chrome and Firefox pointer adapters time a held press with the shared wait.',
      from: { pathNot: [...sharedAdapterImporters, '^src/(?:chrome|firefox)/interactions[.]js$'] },
      to: { path: sharedHold },
    },
    {
      name: 'companion-internals-stay-in-companion',
      severity: 'error',
      comment: 'The compatibility launcher and other callers outside the companion enter through its CLI.',
      from: { pathNot: '^src/companion/' },
      to: { path: '^src/companion/', pathNot: companionEntry },
    },
    {
      name: 'companion-services-stay-in-cli',
      severity: 'error',
      comment: 'The CLI assembles the installer and MCP service.',
      from: { pathNot: companionEntry },
      to: { path: '^src/companion/(?:install|mcp)[.]mjs$' },
    },
    {
      name: 'native-service-stays-in-companion-cli',
      severity: 'error',
      comment: 'The CLI starts the native service, and the MCP adapter shares its socket path helper.',
      from: { pathNot: [companionEntry, '^src/companion/mcp[.]mjs$'] },
      to: { path: '^src/companion/companion[.]mjs$' },
    },
    {
      name: 'controller-public-entry',
      severity: 'error',
      comment: 'External controller callers use its public entry so its implementations can evolve internally.',
      from: { pathNot: controller },
      to: { path: controller, pathNot: `${controller}index[.]js$` },
    },
    {
      name: 'runtime-no-dev-dependencies',
      severity: 'error',
      comment: 'Runtime modules must work without development dependencies.',
      from: { path: '^(?:src|apps)/' },
      to: { dependencyTypes: ['npm-dev'] },
    },
    {
      name: 'not-to-unresolvable',
      severity: 'error',
      comment: 'Catch missing modules before a browser package or script needs them.',
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    // Analyze only repo source, retaining edges to npm packages for dependency classification.
    doNotFollow: { path: '^(?!(?:src|apps|scripts)/)|(?:^|/)node_modules(?:/|$)' },
    exclude: '^(?:dist|test/fixtures)/',
    // src/package.json sets the module type. The root manifest lists devDependencies.
    combinedDependencies: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
