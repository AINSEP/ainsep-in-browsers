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

export function permissionOrigin(url) {
  return `${url.protocol}//${url.hostname}/*`;
}

export function safeUrl(value) {
  const url = webUrl(value);
  return url ? `${url.origin}${url.pathname}`.slice(0, 300) : '';
}
