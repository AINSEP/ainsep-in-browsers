import { artifactBytes } from '../file-export.js';
import { webUrl } from '../urls.js';
import { withPageOverlaysHidden } from './agent-glow.js';
import { imageFileExtension, storeGenerated } from './generated-files.js';

async function checkActive(browser, tab) {
  const current = await browser.activeTab(tab.windowId);
  if (current?.id !== tab.id || current.url !== tab.url) throw new Error('activeTabChanged');
}

async function maskedPicture(context, tab, { url, signal }) {
  const { browser, capture } = context;
  const frames = await browser.frames(tab.id);
  const main = frames?.find(
    ({ frameId, documentLifecycle, url: href }) => frameId === 0 && documentLifecycle === 'active' && href === url.href,
  );
  if (!main?.documentId || !(await browser.hasAccess(url))) throw new Error('pagePictureUnavailable');
  return withPageOverlaysHidden(context, tab.id, () =>
    capture.screenshot({
      tabId: tab.id,
      origin: url.origin,
      documentId: main.documentId,
      signal,
    }),
  );
}

async function protectedPicture(browser, windowId) {
  try {
    return await browser.captureVisiblePicture(windowId);
  } catch {
    // A toolbar that only opens the side panel does not always grant temporary capture access.
    throw new Error('pagePictureUseMenu');
  }
}

export async function capturePagePicture(context, tab, signal) {
  const { browser } = context;
  await checkActive(browser, tab);
  signal?.throwIfAborted();
  const file = String(tab.url).startsWith('file:');
  const found = webUrl(tab.url);
  const url = found && (!file || (await browser.hasAccess(found))) ? found : null;
  const image = url
    ? await maskedPicture(context, tab, { url, signal })
    : await protectedPicture(browser, tab.windowId);
  await checkActive(browser, tab);
  signal?.throwIfAborted();
  if (url) return { image, masked: true };
  return { image, masked: false, reason: file ? 'fileAccess' : 'scripts' };
}

export function retainPagePicture(context, owner, { tabId, image }) {
  const { mimeType } = image;
  return storeGenerated(context, owner, {
    filename: `page-picture.${imageFileExtension(mimeType)}`,
    mimeType,
    chunks: [artifactBytes(image)],
    tabId,
  });
}
