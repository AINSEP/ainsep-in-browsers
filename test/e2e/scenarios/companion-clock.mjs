import { pathToFileURL } from 'node:url';

function inlineModule(source) {
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}

export function companionDeadlinePreload(entry) {
  const entryUrl = pathToFileURL(entry).href;
  const companion = new URL('./companion.mjs', entryUrl).href;
  // Four 110 s work units must expire before the real 12 s page wait. Scale the clock and its timers together.
  const adapter = inlineModule(`
    import { startCompanion as start } from ${JSON.stringify(companion)};
    const scale = 100;
    export function startCompanion(options) {
      return start({
        ...options,
        now: () => performance.now() * scale,
        setTimeout: (callback, duration) => setTimeout(callback, duration / scale),
      });
    }
  `);
  // Wrap the CLI's dependency only. The packaged CLI still validates the native caller and starts the real bridge.
  const loader = inlineModule(`
    export function resolve(specifier, context, nextResolve) {
      if (specifier === './companion.mjs' && context.parentURL === ${JSON.stringify(entryUrl)}) {
        return { url: ${JSON.stringify(adapter)}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `);
  return inlineModule(`import { register } from 'node:module'; register(${JSON.stringify(loader)});`);
}
