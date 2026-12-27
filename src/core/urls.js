// The browser itself keeps extensions out of its own pages and other extensions, and refuses to navigate them to
// script URLs. This extension's own pages hold the person's switches and approval cards, so agents stay out of them.
const browserSchemes = new Set([
  'chrome:',
  'chrome-untrusted:',
  'chrome-search:',
  'chrome-error:',
  'devtools:',
  'edge:',
  'view-source:',
  'resource:',
  'javascript:',
  'chrome-extension:',
  'moz-extension:',
]);

// Each browser keeps extensions out of its own add-on store only, so the running browser's ports name those pages.
let storePages = [];
export function setStorePages(pages = []) {
  storePages = pages;
}

// Extensions can never read or act on these pages. Every other address is left for the browser to allow or refuse.
function browserRefuses(url) {
  if (browserSchemes.has(url.protocol)) return true;
  // Only the blank documents are open to extensions. The browser's settings pages use about: too.
  if (url.protocol === 'about:') return !['blank', 'srcdoc'].includes(url.pathname);
  return storePages.some((page) => `${url.hostname}${url.pathname}`.startsWith(page));
}

export function webUrl(value) {
  try {
    const url = new URL(value);
    return browserRefuses(url) ? null : url;
  } catch {
    return null;
  }
}

// Treats each * in the pattern as any run of characters and compares everything else exactly.
export function matchesUrl(pattern, href) {
  const [start, ...middle] = pattern.split('*');
  const end = middle.pop();
  if (end === undefined) return href === pattern;
  if (!href.startsWith(start)) return false;
  let position = start.length;
  for (const part of middle) {
    const found = href.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
  }
  return href.endsWith(end) && href.length - end.length >= position;
}

export function permissionOrigin(url) {
  return `${url.protocol}//${url.hostname}/*`;
}

// File addresses have the origin "null", which cannot be joined back to a path.
export function addressPrefix(origin) {
  return origin === 'null' ? 'file://' : origin;
}

// Names the site of an address. File and data addresses have no origin, so their scheme stands in for it.
export function siteOf(url) {
  return url.origin === 'null' ? `${url.protocol}//` : url.origin;
}

export function safeUrl(value) {
  const url = webUrl(value);
  if (!url) return '';
  // Credentials, queries and fragments often carry secrets, so reports leave them out.
  url.username = url.password = url.search = url.hash = '';
  return url.href.slice(0, 300);
}
