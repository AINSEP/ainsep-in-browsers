import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { renderMarkdown } from '../../../../src/core/markdown.js';
import { operateOnDocument } from '../../../../src/core/page/page.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

const origin = 'https://fixture.test';

function contentPage(t, markup, { closed } = {}) {
  const { window } = new JSDOM(markup, { url: `${origin}/start`, pretendToBeVisual: true });
  const { document } = window;
  // jsdom has no layout, so every element that a style does not hide gets a box and its text.
  window.Element.prototype.getClientRects = () => [{ width: 8, height: 8 }];
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() {
      return this.textContent;
    },
  });
  globals(t, {
    window,
    document,
    location: window.location,
    HTMLElement: window.HTMLElement,
    getComputedStyle(element) {
      const { visibility, opacity, display, whiteSpace } = window.getComputedStyle(element);
      return { visibility: visibility || 'visible', opacity, display, whiteSpace: whiteSpace || 'normal' };
    },
    // Stands in for the extension API that opens closed shadow roots.
    chrome: { dom: { openOrClosedShadowRoot: (el) => (el === closed?.host ? closed : null) } },
  });
  t.after(() => window.close());
  const read = (options) => operateOnDocument({ kind: 'read-content', origin, ...options });
  return { window, document, read, markdown: () => renderMarkdown(read().tokens) };
}

test('page content keeps headings, links, lists, tables, code and image descriptions', (t) => {
  const { read, markdown } = contentPage(
    t,
    `<title>Guide</title><nav>Menu</nav><main>
      <h1>Guide</h1>
      <p>Read <a href="/start#top">the  start</a>, <a href="javascript:void 0">or run</a> <b>it</b>.</p>
      <a href="/icon" title="Icon link"><i></i></a>
      <a href="mailto:help@fixture.test" aria-label="Help"></a>
      <ol start="3"><li>Third</li></ol><menu><li>Item</li></menu><ul><li>Bullet</li></ul>
      <blockquote>Quote</blockquote><hr>
      <pre class="lang-c++">a\n  b</pre><pre><code class="hljs language-js">c</code></pre><pre>d</pre>
      <img alt="A kite" src="/kite.png"><img alt="" src="/line.png"><img alt="Inline" src="data:image/png;base64,AA=="><img alt="Missing">
      <div role="heading" aria-level="2">Prices</div>
      <table><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Team</td><td>5</td></tr></tbody></table>
      <table role="presentation"><tr><td>Left</td><td>Right<br>side</td></tr></table>
    </main>`,
  );
  const { title, source } = read();
  assert.deepEqual({ title, source }, { title: 'Guide', source: 'main' });
  assert.equal(
    markdown(),
    [
      '# Guide',
      `Read [the start](${origin}/start#top), or run **it**.`,
      `[Icon link](${origin}/icon) [Help](mailto:help@fixture.test)`,
      '3. Third',
      '- Item',
      '- Bullet',
      '> Quote',
      '---',
      '```c++\na\n  b\n```',
      '```js\nc\n```',
      '```\nd\n```',
      `![A kite](${origin}/kite.png)![Inline]()![Missing]()`,
      '## Prices',
      '| Plan | Price |\n| --- | --- |\n| Team | 5 |',
      'Left',
      'Right\nside',
    ].join('\n\n'),
  );
});

test('page content leaves out what the page does not show', (t) => {
  const { document, markdown } = contentPage(
    t,
    `<body><script>run()</script><!-- note --><p style="display:none">Gone</p>
      <p style="visibility:hidden">Unseen <img alt="Unseen" src="/a.png"><span style="visibility:visible">seen</span></p>
      <label>Name <input value="typed"></label><textarea>typed</textarea><select><option>Choice</option></select>
      <details><summary>More</summary><p>Folded</p></details><details open><summary>Less</summary><p>Unfolded</p></details>
      <p style="white-space:pre-wrap">Line\u0007 one\nline two</p>
      <p id="open"></p><p id="glow">AINSEP is working here</p></body>`,
  );
  document.getElementById('open').attachShadow({ mode: 'open' }).innerHTML = '<b>In a component</b>';
  globals(t, { __ainsepAgentGlow: { host: document.getElementById('glow') } });
  assert.equal(
    markdown(),
    ['seen', 'Name', 'More', 'Less', 'Unfolded', 'Line one\nline two', '**In a component**'].join('\n\n'),
  );
});

test('page content reads eligible text inside a closed component', (t) => {
  const closed = { mode: 'closed', childNodes: [], host: undefined };
  const { document, markdown } = contentPage(t, '<p>Page</p><p id="host">Slotted</p>', { closed });
  closed.host = document.getElementById('host');
  const root = closed.host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<strong>Internal</strong><slot></slot>';
  closed.childNodes = root.childNodes;
  closed.querySelectorAll = root.querySelectorAll.bind(root);
  assert.equal(markdown(), 'Page\n\n**Internal**Slotted');
});

test('page content comes from the longest article or the body when there is no main part', (t) => {
  const { document, read, markdown } = contentPage(
    t,
    '<main> </main><article>Short</article><article>The longer one</article><article>Tiny</article><footer>End</footer>',
  );
  assert.equal(read().source, 'article');
  assert.equal(markdown(), 'The longer one');
  for (const article of document.querySelectorAll('article')) article.remove();
  assert.equal(read().source, 'body');
  assert.equal(markdown(), 'End');
});

test('an embedded document gives its whole body, or nothing while it is collapsed', (t) => {
  const { window, read } = contentPage(t, '<main>Main</main><p>Rest</p>');
  const embedded = read({ embedded: true });
  assert.equal(embedded.source, 'body');
  assert.equal(renderMarkdown(embedded.tokens), 'Main\n\nRest');
  window.innerHeight = 0;
  assert.deepEqual(read({ embedded: true }).tokens, []);
});

test('page content only names a document that shows a PDF file', (t) => {
  const { document, read } = contentPage(t, '<embed type="application/pdf">');
  Object.defineProperty(document, 'contentType', { value: 'application/pdf' });
  assert.deepEqual(read(), { pdf: true });
});
