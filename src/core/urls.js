export function webUrl(value) {
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      ['chromewebstore.google.com', 'addons.mozilla.org'].includes(url.hostname) ||
      (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore'))
    )
      return null;
    return url;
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

export function safeUrl(value) {
  const url = webUrl(value);
  return url ? `${url.origin}${url.pathname}`.slice(0, 300) : '';
}
