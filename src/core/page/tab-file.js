/**
 * Runs in a private tab, so a request carries that window's own sign-ins and a saved file stays private.
 * The steps of one file arrive as separate calls, so its bytes stay in this isolated world between them.
 */
export async function tabFile({ step, key, url, start, end, data, mimeType, filename }) {
  const files = (globalThis.ainsepTabFiles ??= new Map());
  const file = files.get(key) ?? { parts: [] };
  files.set(key, file);
  const steps = {
    async fetch() {
      const response = await fetch(url, { credentials: 'include', cache: 'no-store' });
      if (!response.ok) return { status: response.status };
      const blob = await response.blob();
      file.parts.push(blob);
      return { size: blob.size, contentType: blob.type };
    },
    async read() {
      const bytes = new Uint8Array(await new Blob(file.parts).slice(start, end).arrayBuffer());
      let binary = '';
      // Build the binary string in blocks so a large part does not overflow the argument limit.
      for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
      return { data: btoa(binary) };
    },
    put: () => ({ parts: file.parts.push(Uint8Array.from(atob(data), (character) => character.charCodeAt(0))) }),
    link: () => ({ href: (file.href = URL.createObjectURL(new Blob(file.parts, { type: mimeType }))) }),
    click() {
      const anchor = document.createElement('a');
      anchor.href = file.href;
      anchor.download = filename;
      anchor.click();
      return {};
    },
    release() {
      if (file.href) URL.revokeObjectURL(file.href);
      files.delete(key);
      return {};
    },
  };
  try {
    return { ok: true, ...(await steps[step]()) };
  } catch (error) {
    return { ok: false, error: String(error?.message) };
  }
}
