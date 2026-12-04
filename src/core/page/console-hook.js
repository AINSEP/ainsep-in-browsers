// Console tracking without a debugger. hookPageConsole runs in the page's main world, where it wraps the
// console methods and listens for uncaught errors. It hands each entry as JSON text to relayPageConsole in
// the extension's isolated world, which forwards it to the background. Both are serialized into the page,
// so each must stay self-contained.

export function hookPageConsole(eventName) {
  const marker = Symbol.for(`${eventName}:hook`);
  if (globalThis[marker]) return;
  Object.defineProperty(globalThis, marker, { value: true });
  // Firefox stack frames read "name@url:line:column".
  const stackFrame = /@(.+):(\d+):\d+$/u;
  // Long enough for a typical message with its stack trace.
  const maxTextLength = 2000;
  // Stack lines: this hook's caller lookup, the console wrapper, then the page code that called the console.
  const callerFrame = 2;
  const levels = new Map([
    ['log', 'log'],
    ['info', 'info'],
    ['warn', 'warning'],
    ['error', 'error'],
    ['debug', 'debug'],
    ['assert', 'error'],
    ['trace', 'other'],
    ['dir', 'other'],
    ['table', 'other'],
  ]);
  const pageConsole = globalThis.console;

  function describe(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack ? `${value}\n${value.stack}` : String(value);
    if (value === null || typeof value !== 'object') return String(value);
    try {
      return JSON.stringify(value) ?? Object.prototype.toString.call(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }

  function caller() {
    const match = stackFrame.exec(new Error().stack?.split('\n')[callerFrame] ?? '');
    return match ? { url: match[1], line: Number(match[2]) } : {};
  }

  function post(entry) {
    const detail = JSON.stringify({ ...entry, text: entry.text.slice(0, maxTextLength), timestamp: Date.now() });
    // The document is the same object in both worlds, so the isolated relay hears events dispatched on it.
    document.dispatchEvent(new CustomEvent(eventName, { detail }));
  }

  function wrap(method, level) {
    const original = pageConsole[method];
    pageConsole[method] = function (...args) {
      const values = method === 'assert' ? args.slice(1) : args;
      if (method !== 'assert' || !args[0]) post({ level, text: values.map(describe).join(' '), ...caller() });
      return original.apply(this, args);
    };
  }

  for (const [method, level] of levels) if (typeof pageConsole[method] === 'function') wrap(method, level);
  globalThis.addEventListener('error', (event) => {
    const text = event.error === undefined ? event.message : describe(event.error);
    post({ level: 'error', exception: true, text: String(text), url: event.filename, line: event.lineno });
  });
  globalThis.addEventListener('unhandledrejection', (event) => {
    post({ level: 'error', exception: true, text: `Uncaught (in promise) ${describe(event.reason)}` });
  });
}

export function relayPageConsole(eventName, messageType) {
  const marker = Symbol.for(`${eventName}:relay`);
  if (globalThis[marker]) return;
  globalThis[marker] = true;
  const { runtime } = globalThis.browser ?? globalThis.chrome;
  document.addEventListener(eventName, (event) => {
    if (typeof event.detail !== 'string') return;
    try {
      runtime.sendMessage({ type: messageType, entry: JSON.parse(event.detail) }).catch(() => {});
    } catch {
      // A page can dispatch the same event with text that is not JSON. Ignore it.
    }
  });
}
