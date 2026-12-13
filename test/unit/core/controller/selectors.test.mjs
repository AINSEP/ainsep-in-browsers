import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';

function findReply(operation, tag, label) {
  return { matches: [{ ref: operation.matchRef, tag, label }] };
}

test('selector find reports missing, invalid, or ambiguous targets across permitted frames', async (t) => {
  let loaded = true;
  const { call, child, state } = await controllerFixture(t, {
    browser: {
      runInPage(_tab, documentId, operation) {
        const main = documentId === 'root';
        switch (operation.selector) {
          case '[':
            return { invalid: true };
          case '#unknown':
            return { matches: [] };
          case '#lost':
            state.frames = state.frames.slice(0, 1);
            return { matches: [] };
          default:
            return main && !loaded ? { matches: [] } : findReply(operation, 'button', main ? 'Main' : 'Frame');
        }
      },
      frames: () => state.frames,
    },
  });
  await assert.rejects(call('browser_find', { selector: '[' }), /Invalid CSS selector/);
  await assert.rejects(call('browser_find', { selector: '#unknown' }), /matched no elements/);
  await assert.rejects(call('browser_find', { selector: 'button' }), /frame 0 <button> Main; frame 3 <button> Frame/);
  loaded = false;
  const result = await call('browser_find', { selector: 'button', frameId: child.frameId });
  assert.equal(result.matches.length, 1);
  assert.deepEqual(result.best, result.matches[0]);
  assert.equal(result.best.label, 'Frame');
  assert.equal(result.best.frameId, child.frameId);
  await assert.rejects(call('browser_find', { selector: '#lost' }), /permitted documents changed/);
});

test('selector actions search granted frames and reuse reference-based guards', async (t) => {
  const { call, child, root, share, controller } = await controllerFixture(t, {
    browser: {
      runInPage(_tab, documentId, operation) {
        if (operation.kind === 'select-elements') {
          return documentId === 'root' ? { matches: [] } : findReply(operation, 'input', 'Sensitive field');
        }
        assert.equal(operation.kind, 'inspect');
        throw new Error('Complete this sensitive action manually.');
      },
    },
  });
  await assert.rejects(call('browser_type', { selector: 'input', text: 'fixture' }), /matched no elements/);
  await share();
  await controller.shareEmbedded({
    tabId,
    owner,
    rootDocumentId: root.documentId,
    documentId: child.documentId,
    origin: new URL(child.url).origin,
    enabled: true,
  });
  await assert.rejects(
    call('browser_type', { selector: 'input', text: 'fixture' }),
    /Complete this sensitive action manually/,
  );
});

test('selector search stops if a document loses host access or the call is cancelled', async (t) => {
  let loseAccess = false;
  const abort = new AbortController();
  const { call } = await controllerFixture(t, {
    browser: {
      hasAccess: (url) => !(loseAccess && url.origin === origin && url.pathname === '/'),
      runInPage(_tab, _document, operation) {
        abort.abort();
        return findReply(operation, 'button', 'Match');
      },
    },
  });
  loseAccess = true;
  await assert.rejects(
    call('browser_find', { selector: 'button', frameId: 0 }),
    /Access to the selector document changed/,
  );
  loseAccess = false;
  await assert.rejects(call('browser_find', { selector: 'button', frameId: 0 }, abort.signal), { name: 'AbortError' });
});

test('embedded selector screenshots crop a masked viewport and detect a moving frame target', async (t) => {
  let measure = 0;
  let moving = false;
  const { call, child, state } = await controllerFixture(
    t,
    {
      browser: {
        runInPage(_tabId, documentId, operation) {
          if (operation.kind === 'select-elements') {
            return documentId === 'root' ? { matches: [] } : findReply(operation, 'button', 'Frame button');
          }
          assert.equal(operation.kind, 'embedded-capture-selection');
          const x = moving ? ++measure : 1;
          return { selection: { x, y: 2, width: 4, height: 3 } };
        },
        frameGeometry(_tabId, _document, { kind, point }) {
          if (kind === 'parent-index') return { index: 0 };
          return { x: point.x + 10, y: point.y + 20 };
        },
      },
      capture: {
        screenshot({ region, elementRef, pictureId }) {
          assert.deepEqual(region, { x: 11, y: 22, width: 4, height: 3 });
          assert.equal(elementRef, undefined);
          assert.equal(pictureId, undefined);
          return { regionsMasked: 1, mimeType: 'image/png', data: 'AA==', width: 4, height: 3 };
        },
      },
    },
    { reviewActions: false },
  );
  // Model a same-origin frame that is already covered by the tab share.
  child.url = `${origin}/frame`;
  assert.equal(state.frames[1], child);
  const image = await call('browser_screenshot', { selector: 'button' });
  assert.equal(image.regionsMasked, 1);
  moving = true;
  await assert.rejects(call('browser_screenshot', { selector: 'button' }), /screenshot element moved/);
});

test('main document selector screenshots retain element capture', async (t) => {
  const captures = [];
  const probes = [];
  const { call } = await controllerFixture(
    t,
    {
      browser: {
        runInPage(tabId, documentId, operation) {
          probes.push({ tabId, documentId, ...operation });
          return findReply(operation, 'button', 'Main');
        },
      },
      capture: {
        screenshot(target) {
          captures.push(target);
          return { regionsMasked: 0, mimeType: 'image/png', data: 'AA==', width: 4, height: 3 };
        },
      },
    },
    { reviewActions: false },
  );
  const result = await call('browser_screenshot', { selector: '#main' });
  assert.deepEqual(
    probes.map(({ documentId, selector }) => [documentId, selector]),
    [['root', '#main']],
  );
  assert.deepEqual(
    captures.map(({ tabId, documentId, elementRef }) => [tabId, documentId, elementRef]),
    [[tabId, 'root', probes[0].matchRef]],
  );
  assert.match(captures[0].elementRef, /:1$/);
  assert.deepEqual(
    [result.width, result.height, result.regionsMasked, result.image],
    [4, 3, 0, { mimeType: 'image/png', data: 'AA==' }],
  );
});

test('a missing frame inventory or concurrent tab close cannot dispatch selector writes', async (t) => {
  for (const closed of [false, true]) {
    const { browser, call, controller, state } = await controllerFixture(t);
    let reads = 0;
    browser.frames = async () => {
      if (++reads < 4) return state.frames;
      if (closed) controller.tabClosed(tabId);
      return null;
    };
    await assert.rejects(
      call('browser_click', { selector: 'button' }),
      closed ? /released/ : /page or session changed/,
    );
  }
});
