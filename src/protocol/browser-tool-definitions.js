import {
  tabId,
  frameId,
  ref,
  selector,
  body,
  annotations,
  url,
  choice,
  regionSize,
  id,
  screenshotRegion,
  pageTextOffset,
  pageTextChars,
  maxImageBytes,
  query,
} from './tool-schemas.js';

const positiveNumber = { type: 'number', exclusiveMinimum: 0 };
const nonnegative = { type: 'number', minimum: 0 };
const positiveInteger = { type: 'integer', minimum: 1 };
const boolean = { type: 'boolean' };
export const emulationSettings = {
  viewport: body(
    {
      width: positiveInteger,
      height: positiveInteger,
      deviceScaleFactor: positiveNumber,
      mobile: boolean,
      orientation: choice('portrait', 'landscape'),
    },
    ['width', 'height'],
  ),
  touch: body({ enabled: boolean, maxTouchPoints: positiveInteger }, ['enabled']),
  geolocation: body(
    {
      // Valid coordinates are bounded by the poles and antimeridian.
      latitude: { type: 'number', minimum: -90, maximum: 90 },
      longitude: { type: 'number', minimum: -180, maximum: 180 },
      accuracy: nonnegative,
    },
    ['latitude', 'longitude'],
  ),
  timezone: url,
  locale: url,
  media: body({
    type: choice('screen', 'print'),
    features: { type: 'array', items: body({ name: url, value: url }, ['name', 'value']) },
  }),
  cpuSlowdown: { type: 'number', minimum: 1 },
  network: body({
    offline: boolean,
    latencyMs: nonnegative,
    downloadBytesPerSecond: positiveNumber,
    uploadBytesPerSecond: positiveNumber,
  }),
};

const cookieInput = body(
  {
    name: url,
    value: { type: 'string' },
    domain: url,
    path: url,
    secure: boolean,
    sameSite: choice('strict', 'lax', 'no_restriction', 'unspecified'),
    expirationDate: { type: 'number' },
  },
  ['name', 'value'],
);

const authenticatorOptions = body({
  protocol: choice('ctap2', 'u2f'),
  transport: choice('usb', 'nfc', 'ble', 'internal'),
  residentKey: boolean,
  userVerification: boolean,
  automaticPresence: boolean,
  verified: boolean,
});

export const browserTools = {
  browser_webauthn: {
    name: 'browser_webauthn',
    description:
      'Create and manage ephemeral virtual authenticators for testing WebAuthn in a shared Chrome tab. Configure automatic presence and verification on an existing test device.',
    inputSchema: body(
      {
        tabId,
        action: choice('create', 'list', 'configure', 'remove', 'clear'),
        authenticatorId: id,
        options: authenticatorOptions,
      },
      ['tabId', 'action'],
    ),
    annotations: annotations(false, { destructiveHint: true }),
  },
  browser_storage: {
    name: 'browser_storage',
    description:
      'List, read, set, delete or clear application cookies, local or session storage, and IndexedDB records in the selected document. Sensitive values are marked hidden. A long value from get arrives in pages: continue with offset set to nextOffset.',
    inputSchema: body(
      {
        tabId,
        area: choice('cookies', 'local', 'session', 'indexedDB'),
        action: choice('list', 'get', 'set', 'delete', 'clear'),
        frameId,
        key: { type: 'string' },
        value: { type: 'string' },
        cookie: cookieInput,
        cookieId: id,
        database: url,
        store: url,
        index: url,
        idbKey: { type: 'string' },
        json: { type: 'string' },
        cursor: url,
        limit: positiveInteger,
        offset: pageTextOffset,
        maxChars: pageTextChars,
      },
      ['tabId', 'area', 'action'],
    ),
    annotations: annotations(false, { destructiveHint: true }),
  },
  browser_emulate: {
    name: 'browser_emulate',
    description:
      'Set, inspect or reset viewport, touch, location, time zone, locale, media, CPU or network emulation for a Chrome tab share. Applies to the top page. Cross-site frames and workers are outside emulation coverage.',
    inputSchema: body(
      {
        tabId,
        action: choice('set', 'status', 'reset'),
        ...emulationSettings,
        reset: { type: 'array', items: choice(...Object.keys(emulationSettings)) },
      },
      ['tabId', 'action'],
    ),
    annotations: annotations(false),
  },
  browser_history: {
    name: 'browser_history',
    description:
      'Reload the shared page or move one entry backward or forward in its browser history. Take a fresh snapshot afterward. Use list_tasks for saved sidebar tasks, or search_history and search_bookmarks to browse the browser library.',
    inputSchema: body({
      tabId,
      direction: choice('back', 'forward', 'reload'),
      action: choice('list_tasks', 'search_history', 'search_bookmarks'),
      query: { type: 'string' },
      startTime: { type: 'integer', minimum: 0 },
      endTime: { type: 'integer', minimum: 0 },
      offset: { type: 'integer', minimum: 0 },
      count: positiveInteger,
    }),
    annotations: annotations(false),
  },
  browser_screenshot: {
    name: 'browser_screenshot',
    description:
      'Capture a masked image of the viewport, a viewport CSS region, the visible part of an element by main-page ref or CSS selector in the page or permitted frames, or a full page. A region or element returns that area at up to native resolution, so use it to zoom in. Only viewport-based captures can return an ID for visual pointer actions. Choose JPEG, PNG or WebP, fit, CSS or device scale, and inline, artifact or file output. Set changes to outline what changed since the previous capture of the same view. Pass maskRefs to cover the rendered boxes of additional elements by current ref, including in shared frames.',
    inputSchema: body(
      {
        tabId,
        ref,
        selector,
        region: screenshotRegion,
        fullPage: {
          type: 'boolean',
          description:
            'Capture the whole main page without scrolling. Use on static pages with no fixed or sticky content.',
        },
        maskRefs: { type: 'array', items: ref },
        // A very small budget cannot hold a useful masked screenshot.
        changes: { type: 'boolean' },
        format: choice('jpeg', 'png', 'webp'),
        quality: { type: 'integer', minimum: 0, maximum: 100 },
        scale: choice('fit', 'css', 'device'),
        output: choice('inline', 'artifact', 'file'),
        saveAs: selector,
        imageBytes: {
          type: 'integer',
          minimum: 4000,
          maximum: maxImageBytes,
          description: 'Optional maximum size of the returned base64 image.',
        },
      },
      ['tabId'],
    ),
    annotations: annotations(true),
  },
  browser_record: {
    name: 'browser_record',
    description:
      'Start a masked clip on a shared tab, stop it, then export the file. Choose GIF or WebM, a viewport CSS region, pointer and click markers, and a caption when starting. Export returns the completed download ID, absolute path, filename, MIME type and byte count.',
    inputSchema: body(
      {
        action: choice('start', 'stop', 'export'),
        tabId,
        recordingId: id,
        format: choice('gif', 'webm'),
        region: screenshotRegion,
        pointer: { type: 'boolean' },
        clicks: { type: 'boolean' },
        caption: { type: 'string' },
        followNavigation: { type: 'boolean' },
      },
      ['action'],
    ),
    annotations: annotations(false),
  },
  browser_navigate: {
    name: 'browser_navigate',
    description:
      'Navigate a shared tab to a URL. The tab stays shared across sites. Take a fresh snapshot after the page loads.',
    inputSchema: body({ tabId, url }, ['tabId', 'url']),
    annotations: annotations(false),
  },
  browser_tab: {
    name: 'browser_tab',
    description:
      'Open a page in a shared tab, focus or close a shared tab, or discover tabs and popup windows opened by a shared page. Page-opened tabs and popups are shared automatically with the opener’s agent. Use list_popups with the opener tabId to see each target and its openerTabId. Use adopt_popup with a listed popupTabId if it still needs sharing, then use that tabId for page actions or close. When opening, tabId identifies the parent.',
    inputSchema: body(
      { tabId, action: choice('open', 'focus', 'close', 'list_popups', 'adopt_popup'), url, popupTabId: tabId },
      ['tabId', 'action'],
    ),
    annotations: annotations(false),
  },
  browser_dialog: {
    name: 'browser_dialog',
    description:
      'Watch a shared tab for JavaScript alerts, confirms and prompts from any frame before triggering them. The watch lasts until stop or the tab is released. Check status, accept or dismiss the observed dialog. Prompts that ask for a secret stay with the user.',
    inputSchema: body(
      { tabId, action: choice('watch', 'status', 'accept', 'dismiss', 'stop'), text: { type: 'string' } },
      ['tabId', 'action'],
    ),
    annotations: annotations(false),
  },
  browser_diagnostics: {
    name: 'browser_diagnostics',
    description:
      'Observe console and network event counts on the shared tab. Enable detail to include individual timing and status events, up to 1,000 of each. Start, stop or discard a Chrome engine trace for the tab share.',
    // A minimum sample gives event listeners time to observe delayed page activity.
    inputSchema: body(
      {
        tabId,
        action: choice('sample', 'startTrace', 'traceStatus', 'stopTrace', 'discardTrace'),
        detail: boolean,
        // A sample needs a useful observation window before returning diagnostics.
        durationMs: { type: 'integer', minimum: 250 },
        traceId: id,
        output: choice('artifact', 'file'),
        saveAs: url,
      },
      ['tabId'],
    ),
    annotations: annotations(true),
  },
  browser_pdf: {
    name: 'browser_pdf',
    description:
      'Save a PDF of the shared page in Chrome downloads. Returns the download ID, filename, MIME type, byte count, completion state and absolute path once saved.',
    inputSchema: body({ tabId }, ['tabId']),
    annotations: annotations(false),
  },
  browser_download: {
    name: 'browser_download',
    description:
      'Save a file from an exact URL using browser downloads. A #fragment is ignored and redirects are followed. Returns downloadId, filename, mimeType, bytes, complete and a reusable fileId. When complete is true, path is the absolute local path and filename is the final filename. Set startOnly for a receipt as soon as the browser starts saving, then use browser_wait download_complete with the downloadId.',
    inputSchema: body({ tabId, url, startOnly: { type: 'boolean' } }, ['tabId', 'url']),
    annotations: annotations(false),
  },
  browser_fetch: {
    name: 'browser_fetch',
    description:
      'Send an HTTP request from the shared page with its browser-managed sign-in. The method defaults to GET; set headers and a text body as needed. Relative URLs resolve in the page. A request that changes something at a payment address waits for sidebar approval. Other DELETE requests also require sidebar approval unless your MCP client provides its own approvals. Returns masked text, JSON or Markdown with HTTP status, or an artifact for binary responses.',
    inputSchema: body(
      {
        tabId,
        url: { type: 'string', minLength: 1 },
        method: { type: 'string', minLength: 1 },
        headers: { type: 'array', items: body({ name: query, value: { type: 'string' } }, ['name', 'value']) },
        body: { type: 'string' },
        format: choice('auto', 'text', 'json', 'markdown'),
        offset: pageTextOffset,
        maxChars: pageTextChars,
      },
      ['tabId', 'url'],
    ),
    annotations: annotations(false, { destructiveHint: true }),
  },

  browser_resize: {
    name: 'browser_resize',
    description:
      'Resize the browser window that holds a shared tab to an outer width and height in CSS pixels. The screen or operating system can limit the size, so check the returned window size and use browser_page_metrics for the new viewport.',
    inputSchema: body({ tabId, width: regionSize, height: regionSize }, ['tabId', 'width', 'height']),
    annotations: annotations(false),
  },
};
