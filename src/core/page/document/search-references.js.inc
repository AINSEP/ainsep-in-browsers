
  function searchReferenceId() {
    // getRandomValues works in HTTP documents. Four 32-bit words form the 128-bit reference prefix.
    const words = crypto.getRandomValues(new Uint32Array(4));
    // Render each word as eight hex digits so the same ref format works for per-frame results.
    const [a, b, c, d] = Array.from(words, (word) => word.toString(16).padStart(8, '0'));
    return `${a}-${b.slice(0, 4)}-${b.slice(4)}-${c.slice(0, 4)}-${c.slice(4)}${d}`;
  }

  // Keep a single live reference per element. A detached node may already have been pruned from the registry.
  function existingRef(el) {
    const ref = globalThis.__ainsepStableRefs?.get(el);
    if (globalThis.__ainsepDocumentNodes.get(ref)?.el === el) return ref;
  }

  function stableRef(el, proposed) {
    globalThis.__ainsepDocumentNodes ??= new Map();
    globalThis.__ainsepStableRefs ??= new WeakMap();
    const ref = existingRef(el) ?? proposed;
    globalThis.__ainsepStableRefs.set(el, ref);
    globalThis.__ainsepDocumentNodes.set(ref, { el, signature: JSON.stringify(description(el)), stable: true });
    return ref;
  }

  function waitForRef() {
    const reference = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!reference) return { error: 'This reference is no longer available. Take a fresh snapshot.' };
    const matched = visible(reference.el);
    if (matched && !reference.stable && reference.signature !== JSON.stringify(description(reference.el))) {
      return { error: 'The target changed. Take a fresh snapshot.' };
    }
    return { matched, omitted: false };
  }
