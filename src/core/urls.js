import { redactField } from './network-details.js';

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

// One query or fragment parameter: its separator, its name and its value.
const urlParameter = /[?&#][^?&#=]*=[^&#]*/g;
// Short names under which an address carries a credential. Their values count only when they look generated.
const credentialName =
  /^(?:code|key|sig|signature|jwt|auth|sid|sas|session(?:[_-]?id)?|x-amz-(?:credential|signature))$/i;
// A long run with both letters and digits reads as a generated credential rather than a word or a number.
const credentialValue = /^(?=.*[a-z])(?=.*\d)[\w.~+/=-]{16,}$/i;
// A fragment with no name that reads as generated, as a share link carries its key: one unbroken part with letters and
// digits. Words joined by dashes or a route with slashes is a place in the page.
const bareSecret = /^#(?=[^#]*\d)(?=[^#]*[a-z])(?![^#]*[a-z]{4,}[-_.])[\w~+=.-]{16,}$/i;
// Key formats recognizable anywhere: provider API keys, access tokens and signed web tokens.
const knownKey =
  /\b(?:sk-[\w-]{12,}|AIza[\w-]{30,}|gh[pousr]_[a-z0-9]{30,}|github_pat_\w{22,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/gi;
// A data address holds its whole document, so reports show only its start to stay within the message budget.
const dataPreviewChars = 300;

function maskParameter(parameter) {
  const [[name, value]] = new URLSearchParams(parameter.slice(1));
  const secret = redactField(name, value) !== value || (credentialName.test(name) && credentialValue.test(value));
  return secret ? `${parameter.slice(0, parameter.indexOf('='))}=[redacted]` : parameter;
}

// Shows an address in full, hiding only what reads as a secret: sign-in details, keys and tokens.
export function maskedAddress(address) {
  const url = new URL(address);
  url.username = url.password = '';
  if (bareSecret.test(url.hash)) url.hash = '[redacted]';
  const href = url.protocol === 'data:' ? url.href.slice(0, dataPreviewChars) : url.href;
  return href.replace(urlParameter, maskParameter).replace(knownKey, '[redacted]');
}

export function safeUrl(value) {
  const url = webUrl(value);
  return url ? maskedAddress(url) : '';
}
