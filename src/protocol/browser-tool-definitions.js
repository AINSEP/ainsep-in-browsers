import {
  tabId,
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
} from './tool-schemas.js';

export const browserTools = {
  browser_history: {
    name: 'browser_history',
    description:
      'Reload the shared page or move one entry backward or forward in its browser history. Take a fresh snapshot afterward. Use action list_tasks without a tab or direction to read past sidebar tasks.',
    inputSchema: body({ tabId, direction: choice('back', 'forward', 'reload'), action: choice('list_tasks') }),
    annotations: annotations(false),
  },
  browser_screenshot: {
    name: 'browser_screenshot',
    description:
      'Capture a masked image of the viewport, a viewport CSS region, the visible part of an element by main-page ref or CSS selector in the page or permitted frames, or a stable full page in Chrome. A region or element returns that area at up to native resolution, so use it to zoom in. Only viewport-based captures can return an ID for visual pointer actions. Choose JPEG, PNG or WebP, fit, CSS or device scale, and inline, artifact or file output. Set changes to outline what changed since the previous capture of the same view.',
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
      'Start a masked clip on a shared tab, stop it, then export the file. Choose GIF or WebM, a viewport CSS region, pointer and click markers, and a caption when starting.',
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
      'Navigate a shared tab to an HTTP(S) URL. The tab stays shared across sites. Take a fresh snapshot after the page loads.',
    inputSchema: body({ tabId, url }, ['tabId', 'url']),
    annotations: annotations(false),
  },
  browser_tab: {
    name: 'browser_tab',
    description:
      'Open an HTTP(S) page in a shared tab, focus or close a shared tab, or discover tabs and popup windows opened by a shared page. Use list_popups with the opener tabId. Use adopt_popup with that opener tabId and a listed popupTabId, then use the returned tabId for page actions or close. When opening, tabId identifies the parent.',
    inputSchema: body(
      { tabId, action: choice('open', 'focus', 'close', 'list_popups', 'adopt_popup'), url, popupTabId: tabId },
      ['tabId', 'action'],
    ),
    annotations: annotations(false),
  },
  browser_dialog: {
    name: 'browser_dialog',
    description:
      'Watch a shared tab for JavaScript alerts, confirms and prompts before triggering them. Check status, accept or dismiss the observed dialog.',
    inputSchema: body(
      { tabId, action: choice('watch', 'status', 'accept', 'dismiss', 'stop'), text: { type: 'string' } },
      ['tabId', 'action'],
    ),
    annotations: annotations(false),
  },
  browser_diagnostics: {
    name: 'browser_diagnostics',
    description:
      'Observe console and network event counts on the shared tab. Enable detail to include bounded individual timing and status events.',
    // A minimum sample gives event listeners time to observe delayed page activity.
    inputSchema: body({ tabId, detail: { type: 'boolean' }, durationMs: { type: 'integer', minimum: 250 } }, ['tabId']),
    annotations: annotations(true),
  },
  browser_pdf: {
    name: 'browser_pdf',
    description:
      'Save a PDF of the shared page in Chrome downloads. Returns the completed file’s absolute local path and byte count.',
    inputSchema: body({ tabId }, ['tabId']),
    annotations: annotations(false),
  },
  browser_download: {
    name: 'browser_download',
    description:
      'Save a file from an exact HTTP(S) URL using browser downloads. Use the final URL for a redirect. Returns the completed file’s absolute local path and byte count. Set startOnly to receive the downloadId after the browser starts saving, then use browser_wait download_complete.',
    inputSchema: body({ tabId, url, startOnly: { type: 'boolean' } }, ['tabId', 'url']),
    annotations: annotations(false),
  },
  browser_fetch: {
    name: 'browser_fetch',
    description:
      'Fetch a URL by GET from the shared page with its browser-managed sign-in. Relative URLs resolve in the page. Returns masked text, JSON or Markdown with HTTP status, or an artifact for binary responses.',
    inputSchema: body(
      {
        tabId,
        url: { type: 'string', minLength: 1 },
        format: choice('auto', 'text', 'json', 'markdown'),
        offset: pageTextOffset,
        maxChars: pageTextChars,
      },
      ['tabId', 'url'],
    ),
    annotations: annotations(true),
  },

  browser_resize: {
    name: 'browser_resize',
    description:
      'Resize the browser window that holds a shared tab to an outer width and height in CSS pixels. The screen or operating system can limit the size, so check the returned window size and use browser_page_metrics for the new viewport.',
    inputSchema: body({ tabId, width: regionSize, height: regionSize }, ['tabId', 'width', 'height']),
    annotations: annotations(false),
  },
};
