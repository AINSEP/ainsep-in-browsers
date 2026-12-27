// Chrome serializes this function and executes it in the extension's isolated world.
export function pageMetricsEntry(operation) {
  // Chrome reports "file://" inside a file page while its address has the origin "null", so that origin is not compared.
  if (
    operation.origin !== 'null' &&
    location.origin !== operation.origin &&
    !operation.origins?.includes(location.origin)
  ) {
    return { error: 'The page changed to a different site.' };
  }

  function pageMetrics() {
    const navigation = /** @type {PerformanceNavigationTiming | undefined} */ (
      performance.getEntriesByType('navigation')[0]
    );
    // An hour is the longest navigation timing that still means something to a reader.
    const metric = (value) =>
      Number.isFinite(value) && value > 0 ? Math.min(3_600_000, Math.round(value)) : undefined;
    const resourceTypes = { script: 0, stylesheet: 0, image: 0, request: 0, frame: 0, other: 0 };
    const group = {
      script: 'script',
      css: 'stylesheet',
      link: 'stylesheet',
      img: 'image',
      image: 'image',
      fetch: 'request',
      xmlhttprequest: 'request',
      iframe: 'frame',
      frame: 'frame',
    };
    const resources = /** @type {PerformanceResourceTiming[]} */ (performance.getEntriesByType('resource'));
    // Counting this many takes a few milliseconds. A page can raise its own resource buffer far beyond it.
    const sampleLimit = 100_000;
    for (const entry of resources.slice(0, sampleLimit)) {
      resourceTypes[Object.hasOwn(group, entry.initiatorType) ? group[entry.initiatorType] : 'other']++;
    }
    return {
      readyState: document.readyState,
      viewport: {
        width: Math.round(visualViewport?.width ?? innerWidth),
        height: Math.round(visualViewport?.height ?? innerHeight),
      },
      ...(navigation && {
        timingMs: {
          responseStart: metric(navigation.responseStart),
          domInteractive: metric(navigation.domInteractive),
          domContentLoaded: metric(navigation.domContentLoadedEventEnd),
          load: metric(navigation.loadEventEnd),
        },
      }),
      // The count and the flag report the same sample cap.
      resourceTypes,
      sampledResources: Math.min(resources.length, sampleLimit),
      sampleLimited: resources.length > sampleLimit,
    };
  }

  return pageMetrics();
}
