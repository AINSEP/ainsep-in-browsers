import { siteOf, webUrl } from './urls.js';

const blankAddresses = new Set(['about:blank', 'about:srcdoc']);

// A link inside a frame can add a fragment to its address.
function blankAddress({ url }) {
  const [address] = String(url).split('#');
  return blankAddresses.has(address) ? address : undefined;
}

/**
 * Finds the web page behind a frame, given its chain of frames up to the main document. A blank or srcdoc frame
 * belongs to the page that wrote it, and its own location reports the origin "null".
 */
export function frameSite(chain) {
  const owner = webUrl(chain.find((frame) => !blankAddress(frame))?.url);
  if (!owner) return undefined;
  const address = blankAddress(chain[0]);
  const site = siteOf(owner);
  if (address) return { site, origin: 'null', url: address, blank: true };
  return { site, origin: owner.origin, url: owner.href, blank: false };
}
