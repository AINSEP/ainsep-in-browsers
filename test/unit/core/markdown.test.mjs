import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdown } from '../../../src/core/markdown.js';

// Writes an element as the page read reports it: a start token, its content and an end token.
const el = (tag, ...content) => {
  const start = typeof tag === 'string' ? { tag } : tag;
  return [start, ...content.flat(Infinity), { end: start.tag }];
};
const markdown = (...tokens) => renderMarkdown(tokens.flat(Infinity));
const link = (href, ...content) => el({ tag: 'a', href, name: 'Name' }, ...content);

test('headings, paragraphs, line breaks and rules become separate blocks', () => {
  const text = markdown(
    ' ',
    el({ tag: 'heading', level: 2 }, ' A ', el('em', 'title '), { tag: 'br' }, 'in two lines'),
    el({ tag: 'heading', level: 3 }, ' '),
    'Loose  text ',
    el('div', 'First', { tag: 'br' }, ' second '),
    { tag: 'hr' },
    { tag: 'br', block: true },
    el('blockquote', el('div', 'Quoted'), el('div', 'twice')),
    el('blockquote', ' '),
  );
  assert.equal(
    text,
    ['## A _title_ in two lines', 'Loose text', 'First\nsecond', '---', '> Quoted\n> \n> twice'].join('\n\n'),
  );
});

test('marks and links touch their words and keep the spaces around them', () => {
  const site = 'https://fixture.test/a_(b)';
  const target = 'https://fixture.test/a_%28b%29';
  assert.equal(
    markdown('See', link(site, ' the ', el('strong', 'whole '), 'story '), 'and', el('em', ' '), el('del', 'old'), '.'),
    `See [the **whole** story](${target}) and ~~old~~.`,
  );
  assert.equal(markdown('Icon', el('em'), link(site)), `Icon[Name](${target})`, 'an empty link uses its name');
  assert.equal(markdown(el('code', 'npm test'), ' ', el('code', 'a`b')), '`npm test` ``a`b``');
});

test('a link around blocks stays one link, and emphasis around blocks is dropped', () => {
  const href = 'https://fixture.test/card';
  const card = [el({ tag: 'heading', level: 3 }, 'Card'), el('div', 'Details'), { tag: 'hr' }];
  assert.equal(markdown(link(href, card), link(href, 'Next')), `[Card Details](${href}) [Next](${href})`);
  assert.equal(
    markdown(
      el({ tag: 'a', href, name: '', block: true }, 'One'),
      el({ tag: 'a', href, name: '', block: true }, 'Two'),
    ),
    `[One](${href})\n\n[Two](${href})`,
  );
  assert.equal(markdown(el('strong', card)), '### Card\n\nDetails\n\n---');
  assert.equal(markdown('A', el({ tag: 'strong', block: true }, 'B'), 'C'), 'A\n\n**B**\n\nC');
});

test('images name what they show', () => {
  const image = { tag: 'img', name: 'A red  kite', src: 'https://fixture.test/kite.png' };
  assert.equal(markdown('Look: ', image), 'Look: ![A red kite](https://fixture.test/kite.png)');
  assert.equal(markdown({ ...image, src: '', block: true }, 'Caption'), '![A red kite]()\n\nCaption');
});

test('code blocks keep their lines and outgrow the backticks inside them', () => {
  const pre = { tag: 'pre', text: '  if (a)\n    b();\n', language: 'js' };
  assert.equal(markdown(pre), '```js\n  if (a)\n    b();\n```');
  const fences = { tag: 'pre', text: '```\ntext\n```' };
  assert.equal(markdown(fences, { tag: 'pre', text: ' \n' }), '````\n```\ntext\n```\n````');
  assert.equal(markdown(link('https://fixture.test/', { tag: 'pre', text: 'a\nb' })), '[`a b`](https://fixture.test/)');
});

test('lists number and indent their items', () => {
  const inner = el('ul', el('li', 'Inner'), ' ', el('li', ' '));
  assert.equal(
    markdown(el('ul', ' ', el('li', 'One', inner), el('li', el('div', 'Two'), el('div', 'More')))),
    '- One\n  - Inner\n- Two\n  More',
  );
  assert.equal(
    markdown(el({ tag: 'ol', start: 9 }, el('li', 'Nine'), inner, el('li', 'Ten')), el('ol', el('li', 'First'))),
    '9. Nine\n    - Inner\n10. Ten\n\n1. First',
  );
});

const row = (...cells) => el('row', ...cells);
const cell = (content, span) => el({ tag: 'cell', ...span }, content);
const head = (content, span) => el({ tag: 'heading-cell', ...span }, content);

test('tables keep every value in its column', () => {
  const text = markdown(
    el(
      'table',
      el('div', 'Prices'),
      row(head('Plan'), ' ', head('Price', { colSpan: 2 })),
      row(cell('Team', { rowSpan: 2 }), cell('5 | 6'), cell(el('div', 'per', { tag: 'br' }, 'seat'))),
      row(cell('7')),
      row(cell('Solo'), cell('0'), cell('', { rowSpan: 2 })),
      row(cell('Trial'), cell('0')),
    ),
  );
  assert.equal(
    text,
    [
      'Prices\n',
      '| Plan | Price |  |',
      '| --- | --- | --- |',
      '| Team | 5 \\| 6 | per seat |',
      '|  | 7 |  |',
      '| Solo | 0 |  |',
      '| Trial | 0 |  |',
    ].join('\n'),
  );
});

test('a table without a heading row gets an empty one, and tables for layout become blocks', () => {
  const pair = row(head('Size'), cell('Large'));
  assert.equal(markdown(el('table', pair)), '|  |  |\n| --- | --- |\n| Size | Large |');
  assert.equal(markdown(el({ tag: 'table', layout: true }, pair)), 'Size\n\nLarge');
  assert.equal(markdown(el('table', row(cell('Only')), row(cell('column')))), 'Only\n\ncolumn');
  assert.equal(
    markdown(el('table', row(cell('Side'), cell(el('div', el('table', pair)))))),
    'Side\n\n|  |  |\n| --- | --- |\n| Size | Large |',
  );
  assert.equal(markdown(el('table')), '');
});
