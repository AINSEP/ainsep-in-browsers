import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { operateOnDocument } from '../../../../src/core/page/page.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

const origin = 'https://fixture.test';

// jsdom has no layout, so give displayed elements a box and supply default computed visibility.
function textPage(t, markup) {
  const { window } = new JSDOM(markup, { url: `${origin}/article`, pretendToBeVisual: true });
  const { document } = window;
  window.Element.prototype.getClientRects = function () {
    return this.closest('[hidden]') ? [] : [{ width: 10, height: this.id === 'flat' ? 0 : 10 }];
  };
  globals(t, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    location: window.location,
    getComputedStyle(el) {
      const style = window.getComputedStyle(el);
      return { display: style.display || 'inline', opacity: style.opacity, visibility: style.visibility || 'visible' };
    },
  });
  t.after(() => window.close());
  return { document, read: (options) => operateOnDocument({ kind: 'read-text', origin, ...options }) };
}

test('page text prefers the first visible main landmark and normalizes blank lines', (t) => {
  const { read } = textPage(
    t,
    `<title>Fixture story</title>
    <nav>Menu</nav>
    <main hidden>Hidden main</main>
    <div role="main">Lead  \n\n\n\n\tBody\u0007 line<input type="password" value="secret"></div>`,
  );
  assert.deepEqual(read(), {
    title: 'Fixture story',
    source: 'main',
    text: 'Lead\n\n\tBody line',
    offset: 0,
    totalChars: 16,
    truncated: false,
  });
});

test('page text falls back to the longest visible article and then the body', (t) => {
  const { document, read } = textPage(
    t,
    `<article>Short</article><article hidden>A hidden article that is longest</article>
    <article>The longer article</article><article>Tied article text!</article><footer>Footer</footer>`,
  );
  assert.equal(read().source, 'article');
  assert.equal(read().text, 'The longer article', 'keeps the first of two equally long articles');
  for (const article of document.querySelectorAll('article')) article.hidden = true;
  const body = read();
  assert.equal(body.source, 'body');
  assert.equal(body.text, 'Footer');
});

test('page text reads the document root without a body and tolerates a root without innerText', (t) => {
  const { document, read } = textPage(t, '<title>Root</title><p>Paragraph</p>');
  document.body.remove();
  assert.equal(read().text, '', 'the remaining head is not readable page content');
  assert.deepEqual(read(), { title: 'Root', source: 'body', text: '', offset: 0, totalChars: 0, truncated: false });
});

test('page text pages by offset without splitting a surrogate pair and refuses another site', (t) => {
  const { document, read } = textPage(t, '<main></main>');
  const emoji = '\u{1F600}';
  document.querySelector('main').textContent = `${'a'.repeat(999)}${emoji}${'b'.repeat(1500)}`;
  const first = read({ maxChars: 1000 });
  assert.deepEqual([first.text.length, first.truncated, first.nextOffset, first.totalChars], [999, true, 999, 2501]);
  const second = read({ offset: first.nextOffset, maxChars: 1000 });
  assert.equal(second.text, emoji + 'b'.repeat(998));
  assert.deepEqual([second.offset, second.nextOffset], [999, 1999]);
  const last = read({ offset: 1999, maxChars: 1000 });
  assert.deepEqual([last.text, last.truncated, Object.hasOwn(last, 'nextOffset')], ['b'.repeat(502), false, false]);
  assert.equal(read({ offset: 5000 }).text, '', 'an offset past the end returns no text');
  assert.deepEqual(operateOnDocument({ kind: 'read-text', origin: 'https://other.test' }), {
    error: 'The page changed to a different site.',
  });
});

test('page text ignores empty, collapsed, hidden and inert main landmarks', (t) => {
  const { read } = textPage(
    t,
    '<main> </main><main id="flat">Collapsed</main><main style="visibility:hidden">Hidden</main><main inert>Decorative</main><article>Story</article>',
  );
  assert.equal(read().text, 'Story');
});

test('page text only names a document that shows a PDF file', (t) => {
  const { document, read } = textPage(t, '<embed type="application/pdf">');
  Object.defineProperty(document, 'contentType', { value: 'application/pdf' });
  assert.deepEqual(read(), { pdf: true });
});
