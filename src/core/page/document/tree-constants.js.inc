  // A page tree read gives references to the elements that the action tools can target.
  const treeActionable = 'a[href], area[href], button, input:not([type=hidden]), textarea, select, summary, [contenteditable=true], [contenteditable=""], [contenteditable=plaintext-only], [draggable=true], [tabindex]:not([tabindex="-1"]), [onclick], [role~="button"], [role~="link"], [role~="checkbox"], [role~="radio"], [role~="menuitem"], [role~="menuitemcheckbox"], [role~="menuitemradio"], [role~="switch"], [role~="listbox"], [role~="option"], [role~="tab"], [role~="textbox"], [role~="searchbox"], [role~="combobox"], [role~="slider"], [role~="spinbutton"], [role~="treeitem"]';
  const treeNativeControls = 'a[href], button, select, textarea, summary';
  // These elements never render content, and a title element only names its parent.
  const treeSkipped = 'script, style, noscript, template, title';
  // Their contents are field values, embedded documents or media rather than readable children.
  const treeLeaf = 'textarea, iframe, frame, object, embed, video, audio, canvas';
  const treeRoles = {
    area: 'link', article: 'article', aside: 'complementary', blockquote: 'blockquote', caption: 'caption', code: 'code',
    dd: 'definition', details: 'group', dialog: 'dialog', dl: 'list', dt: 'term', fieldset: 'group', figure: 'figure',
    footer: 'contentinfo', form: 'form', header: 'banner', hr: 'separator', iframe: 'iframe', img: 'img', legend: 'legend',
    li: 'listitem', main: 'main', menu: 'list', meter: 'meter', nav: 'navigation', ol: 'list', optgroup: 'group',
    option: 'option', output: 'status', progress: 'progressbar', search: 'search', section: 'region', table: 'table',
    tbody: 'rowgroup', td: 'cell', tfoot: 'rowgroup', th: 'columnheader', thead: 'rowgroup', tr: 'row', ul: 'list',
  };
  const treeInputRoles = { range: 'slider', number: 'spinbutton', search: 'searchbox', image: 'button' };
  // Unnamed wrappers add depth without meaning, so their children are lifted into the parent.
  const treeQuiet = new Set(['generic', 'presentation', 'none', 'region', 'rowgroup']);
  // These roles take their name from their content, which would otherwise repeat as text children.
  const treeContentRoles = new Set(['button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'checkbox', 'radio', 'switch', 'treeitem', 'columnheader', 'rowheader', 'tooltip', 'legend', 'caption']);
  const treeValueless = new Set(['button', 'submit', 'reset', 'image', 'checkbox', 'radio']);
  // Text inside these inline elements continues the surrounding line, so adjacent pieces merge into one text node.
  const treePhrasing = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i',
    'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var']);
  /** @type {[string, (element: Element) => boolean][]} */
  const treeFlags = [
    ['disabled', (el) => el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true'],
    ['selected', (el) => el.getAttribute('aria-selected') === 'true' || (el instanceof HTMLOptionElement && el.selected)],
    ['focused', (el) => hasFocus(el)],
    ['required', (el) => requiredField(el)],
  ];
  // MCP replies carry the result twice, as text and as structured content, under the 1 MiB message limit.
  // Covers the children array punctuation that nesting adds around a node in both copies.
  const treeNesting = 32;
  // The most text one field of a node or one extracted string holds. A node too big for a page is cut further.
  const treeTextLimit = 100_000;
  // Continued ancestors repeat context from an earlier page, so a short name is enough.
  const treeStubLimit = 200;
  // The reference schema numbers at most 999 references for each read id.
  const treeMaxRefs = 999;
  // A very long title would crowd every page header.
  // Each kept page read holds its whole tree, so the oldest goes once this many are being paged.
  const maxTreeReads = 16;
  const treeTitleLimit = 10_000;
  const treeEncoder = new TextEncoder();
