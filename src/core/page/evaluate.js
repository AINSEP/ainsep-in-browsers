// The only page function that runs requested JavaScript from a string. browser_evaluate exists so that an
// agent can run page JavaScript after the user approves each script, like typing it into the DevTools
// console. The Semgrep rule ainsep-page-requested-script-scope keeps its definition in this file.
// It runs in the page's main world and is serialized into the page, so it must stay self-contained.
async function evaluateRequestedPageScript(expression, handoff) {
  // Object.prototype.toString returns "[object Tag]". The tag starts at index 8 and ends before the last character.
  const tagStart = 8;
  const subtypes = new Map([
    ['Error', 'error'],
    ['Date', 'date'],
    ['RegExp', 'regexp'],
    ['Map', 'map'],
    ['Set', 'set'],
    ['WeakMap', 'weakmap'],
    ['WeakSet', 'weakset'],
  ]);
  const sized = (value, name) => `${name}(${value.size})`;
  const counted = (value, name) => `${name}(${value.length})`;
  const describers = {
    error: (value) => (value.stack ? `${value}\n${value.stack}` : String(value)),
    node: (value) => value.nodeName.toLowerCase(),
    date: String,
    regexp: String,
    map: sized,
    set: sized,
    array: counted,
    typedarray: (value, name) => counted({ length: value.length ?? value.byteLength }, name),
  };

  function parses(source) {
    try {
      // Compile without running, so a script runs at most once. Page content security policy can refuse this.
      new Function(source);
      return true;
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  }

  // Run the script as the console would. With top-level await, return a single expression's value, or
  // run statements inside an async function, where a return statement supplies the value.
  function compile() {
    if (parses(expression)) return expression;
    // Drop trailing semicolons and spaces so one expression can sit inside parentheses.
    const awaited = `(async () => (\n${expression.replace(/[\s;]+$/u, '')}\n))()`;
    return parses(awaited) ? awaited : `(async () => {\n${expression}\n})()`;
  }

  function subtypeOf(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (ArrayBuffer.isView(value)) return 'typedarray';
    if (typeof value.nodeType === 'number' && typeof value.nodeName === 'string') return 'node';
    return subtypes.get(Object.prototype.toString.call(value).slice(tagStart, -1));
  }

  function serialize(value, listed) {
    try {
      return JSON.stringify(listed ? [...value] : value);
    } catch {
      // Cyclic objects, BigInt members and data views cannot be copied as JSON. Their description still identifies them.
      return undefined;
    }
  }

  function describePrimitive(value, type) {
    if (type === 'bigint') return { type, description: `${value}n` };
    if (type === 'number' && Object.is(value, -0)) return { type, description: '-0' };
    if (type === 'symbol' || type === 'function' || (type === 'number' && !Number.isFinite(value))) {
      return { type, description: String(value) };
    }
    return { type, value: JSON.stringify(value) };
  }

  function nameOf(value, subtype) {
    const name = value.constructor?.name || 'Object';
    return describers[subtype]?.(value, name) ?? name;
  }

  /** @returns {{type: string, subtype?: string, value?: string, description?: string}} */
  function describe(value) {
    const type = typeof value;
    if (type === 'undefined') return { type };
    if (type !== 'object') return describePrimitive(value, type);
    try {
      const subtype = subtypeOf(value);
      // JSON has no form for a collection, so list its items and keep the description that names it.
      const listed = ['map', 'set', 'typedarray'].includes(subtype);
      const json = listed || ['null', 'array', undefined].includes(subtype) ? serialize(value, listed) : undefined;
      if (json !== undefined && !listed) return { type, value: json };
      return { type, ...(subtype && { subtype }), description: nameOf(value, subtype), ...(json && { value: json }) };
    } catch {
      // Cross-origin wrappers and revoked proxies can throw on any property access.
      return { type, description: 'Object' };
    }
  }

  function errorText(error) {
    try {
      if (error instanceof Error) return describers.error(error);
      const { description, value } = describe(error);
      return `Uncaught ${description ?? value}`;
    } catch {
      return 'Uncaught exception';
    }
  }

  function arm(key, name) {
    let element;
    let seen = 0;
    const receive = (event) => {
      seen++;
      const target = event.composedPath()[0];
      if (target?.nodeType === 1 && target.ownerDocument === document) element = target;
    };
    window.addEventListener(name, receive, true);
    globalThis[key] = {
      dispose: () => window.removeEventListener(name, receive, true),
      element: () => (seen === 1 && element?.isConnected ? element : undefined),
    };
    return { ready: true };
  }

  function take(key) {
    const state = globalThis[key];
    delete globalThis[key];
    state?.dispose();
    return state?.element();
  }

  async function boundEvaluation(element) {
    let requested;
    try {
      // Compile before invoking the callback so a thrown or rejected callback is never retried.
      requested = new Function(`return (\n${expression}\n);`)();
    } catch (error) {
      if (error instanceof EvalError) return { blocked: true };
      return { exception: errorText(error) };
    }
    if (typeof requested !== 'function') return { error: 'With ref, expression must be a JavaScript function.' };
    try {
      return describe(await requested(element));
    } catch (error) {
      return { exception: errorText(error) };
    }
  }

  if (handoff) {
    const { name, phase } = handoff;
    const key = Symbol.for(name);
    if (phase === 'arm') return arm(key, name);
    const element = take(key);
    if (phase === 'clear') return { cleared: true };
    if (!element) return { error: 'The page could not identify one exact referenced element.' };
    return boundEvaluation(element);
  }

  let source;
  try {
    source = compile();
  } catch {
    return { blocked: true };
  }
  try {
    return describe(await (0, eval)(source));
  } catch (error) {
    return { exception: errorText(error) };
  }
}

export { evaluateRequestedPageScript };
