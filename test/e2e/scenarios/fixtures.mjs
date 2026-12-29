import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const fixtureTitle = 'AINSEP scenario fixture';
export const fixtureButton = 'Apply fixture change';
export const initialOutput = 'Waiting';

const home = `<title>${fixtureTitle}</title>
  <h1>${fixtureTitle}</h1>
  <button id="apply" type="button">${fixtureButton}</button>
  <output id="result" for="apply">${initialOutput}</output>
  <p><label>Fixture note <input id="note"></label></p>
  <nav><a href="/next">Next fixture page</a> <a href="/form">Fixture form</a></nav>
  <section style="min-height: 200vh"><h2>Scrollable fixture content</h2></section>
  <script>
    document.querySelector('#apply').addEventListener('click', (event) => {
      document.querySelector('#result').textContent = String(event.isTrusted);
    });
  </script>`;

const form = `<title>AINSEP scenario form</title>
  <h1>Fixture form</h1>
  <form>
    <p><label>Name <input id="name" name="name" required></label></p>
    <p><label>Email <input id="email" name="email" type="email" required></label></p>
    <p><label>Company <input id="company" name="company"></label></p>
    <p><label>Password <input id="password" type="password"></label></p>
    <p><label>Card number <input id="card" autocomplete="cc-number"></label></p>
    <button id="submit" type="submit">Show contact details</button>
  </form>
  <output id="contact">No contact details yet</output>
  <script>
    document.querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault();
      const contact = new FormData(event.currentTarget);
      document.querySelector('#contact').textContent = contact.get('name') + ' · ' + contact.get('email');
    });
  </script>`;

const typeEnter = `<title>Type and Enter</title>
  <form id="search" action="/type-enter-results">
    <label>Search term <input type="search" name="q"></label>
    <button type="submit">Find</button>
  </form>
  <label>Multiline notes <textarea id="notes"></textarea></label>
  <label>Replaced field <input id="replace"></label>
  <script>
    search.addEventListener('submit', () => {
      sessionStorage.setItem('submissions', String(Number(sessionStorage.getItem('submissions')) + 1));
      sessionStorage.setItem('typed-search', search.querySelector('input').value);
    });
    document.querySelector('#replace').addEventListener('input', (event) => {
      const field = event.target;
      const fresh = field.cloneNode();
      field.replaceWith(fresh);
      fresh.focus();
    });
  </script>`;

const dismissFixture = `<title>Dismiss fixture</title>
  <section data-consent role="dialog" aria-label="Cookie preferences" id="cookie-banner">
    <p>Choose cookies</p><button id="accept">Accept all</button>
    <button id="manage">Manage preferences</button>
  </section>
  <header role="dialog" id="no-controls"><p>Notice without a button</p></header>
  <section role="dialog" id="newsletter"><p>Newsletter cover</p><button id="close">No thanks</button></section>
  <iframe title="Consent frame" src="/dismiss-child"></iframe>
  <script>
    globalThis.consent = 'unset';
    const banner = document.getElementById('cookie-banner');
    document.getElementById('accept').onclick = () => { consent = 'accepted'; banner.remove(); };
    document.getElementById('manage').onclick = () => {
      const preferences = document.createElement('section');
      preferences.id = 'preferences';
      preferences.setAttribute('role', 'dialog');
      preferences.setAttribute('data-consent', '');
      preferences.innerHTML = '<p>Cookie settings</p><label>Analytics <input type="checkbox" checked></label>' +
        '<label>Social media <input type="checkbox" checked></label><label>Strictly necessary cookies <input type="checkbox" checked></label>' +
        '<button>Save preferences</button>';
      banner.replaceWith(preferences);
      preferences.querySelector('button').onclick = () => {
        const [analytics, social, necessary] = preferences.querySelectorAll('input');
        consent = analytics.checked || social.checked || !necessary.checked ? 'wrong-preferences' : 'essential';
        preferences.remove();
      };
    };
    document.getElementById('close').onclick = () => document.getElementById('newsletter').remove();
  </script>`;

const dismissChild = `<title>Consent frame</title><div id="host"></div>
  <script>
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<section data-consent role="dialog"><p>Cookies</p><button>Tout refuser</button></section>';
    root.querySelector('button').onclick = () => { root.replaceChildren(); document.title = 'Declined'; };
  </script>`;

const mouseButtons = `<title>Pointer events</title>
  <button id="pick" type="button">Select items</button>
  <button id="drag" type="button" style="display:block;width:320px;height:140px;margin-top:24px">Drag area</button>
  <a id="popup" href="/next">Open next</a>
  <script>
    globalThis.mouseEvents = [];
    globalThis.selectedItems = [];
    pick.addEventListener('click', (event) => {
      if (event.shiftKey) selectedItems.push(1, 2, 3);
      if (event.ctrlKey || event.metaKey) selectedItems.push(5);
    });
    for (const name of ['pointerdown', 'pointermove', 'pointerup', 'click', 'auxclick']) {
      document.addEventListener(name, (event) => {
        if (!event.target.id) return;
        mouseEvents.push({
          name, id: event.target.id, button: event.button, buttons: event.buttons,
          shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey, trusted: event.isTrusted,
        });
      });
    }
  </script>`;

const hold = `<title>AINSEP press and hold fixture</title>
  <h1>Press and hold</h1>
  <button id="confirm" type="button">Hold to confirm</button>
  <button id="open" type="button">Hold to open</button>
  <button id="steady" type="button">Hold steady</button>
  <output id="state">Waiting</output>
  <script>
    globalThis.presses = [];
    let timer;
    let pressed;
    // Each control acts after it was held for half a second.
    const completed = {
      confirm() { document.querySelector('#state').textContent = 'Confirmed'; },
      open() { location.href = '/next'; },
      steady() {},
    };
    document.addEventListener('pointerdown', (event) => {
      const { id } = event.target;
      pressed = performance.now();
      timer = setTimeout(() => completed[id]?.(), 500);
    });
    document.addEventListener('pointerup', (event) => {
      clearTimeout(timer);
      presses.push({ heldFor: Math.round(performance.now() - pressed), trusted: event.isTrusted });
    });
  </script>`;

const parity = `<title>AINSEP observation and form fixture</title>
  <section><h2>Billing</h2><button>Log in</button></section>
  <section><h2>Shipping</h2><button>Log in</button></section>
  <div id="shadow"></div>
  <iframe title="Local frame" src="/local-frame"></iframe>
  <iframe id="external" title="Cross-site frame"></iframe>
  <form>
    <label>Contact name <input name="contact"></label>
    <label>Notes <textarea></textarea></label>
    <label>Delivery <select><option value="slow">Standard</option><option value="fast">Express</option></select></label>
    <fieldset><legend>Plan</legend>
      <label><input type="radio" name="tier" value="basic" checked> Basic</label>
      <label><input type="radio" name="tier" value="plus"> Plus</label>
    </fieldset>
    <label>Updates <input type="checkbox"></label>
    <div contenteditable="true" aria-label="Summary"></div>
    <label>Date <input type="date"></label>
    <label>Volume <input type="range"></label>
    <label>Password <input type="password"></label>
    <label>Regions <select id="regions" multiple>
      <option value="n">North</option><option value="s">South</option>
      <option value="e">East</option><option value="x" disabled>Closed</option>
    </select></label>
  </form>
  <script>
    document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow action</button>';
    const outside = new URL('/outside-frame', location.href);
    outside.hostname = 'localhost';
    document.querySelector('#external').src = outside.href;
  </script>`;

// The first list keeps only its visible rows. The page itself loads two more parts after a scroll to its end.
const scrollingLists = `<title>AINSEP scrolling lists fixture</title>
  <style>#window { height: 200px; overflow-y: auto } #window li { height: 20px } .post { height: 300px }</style>
  <div id="window"><ul id="rows" style="margin: 0; padding: 0; position: relative; height: 2000px"></ul></div>
  <main id="feed"></main><p id="last">Last line</p><button id="corner" type="button">Corner button</button>
  <script>
    const list = document.getElementById('window');
    const draw = () => {
      const first = Math.floor(list.scrollTop / 20);
      document.getElementById('rows').innerHTML = Array.from({ length: Math.min(12, 100 - first) }, (_, index) =>
        '<li style="position: absolute; top: ' + (first + index) * 20 + 'px">Row <b>' + (first + index) + '</b></li>').join('');
    };
    list.addEventListener('scroll', draw);
    draw();
    let parts = 0;
    const load = () => {
      parts += 1;
      document.getElementById('feed').insertAdjacentHTML('beforeend', '<article class="post"><h3>Post ' + parts
        + '</h3></article><article class="post"><h3>Advert</h3></article>');
    };
    load();
    let loading = false;
    document.addEventListener('scroll', () => {
      if (loading || parts === 3 || innerHeight + scrollY < document.documentElement.scrollHeight - 5) return;
      loading = true;
      setTimeout(() => { load(); loading = false; }, 300);
    });
  </script>`;

// The menu opens a moment after its click, and one counter changes without a change in length.
const actionChanges = `<title>AINSEP action changes fixture</title>
  <button id="open" type="button" aria-expanded="false">Open menu</button><div id="menu"></div>
  <p id="count">1 of 9</p><button id="next" type="button">Next page</button>
  <button id="idle" type="button">Idle button</button><p id="outcome"></p>
  <form><label>Quantity <input id="quantity" required></label><button id="save">Save order</button></form>
  <script>
    const at = (id) => document.getElementById(id);
    at('open').addEventListener('click', () => setTimeout(() => {
      at('open').setAttribute('aria-expanded', 'true');
      at('menu').innerHTML = '<button role="menuitem">Archive order</button><p>One action</p>';
      at('menu').firstChild.addEventListener('click', () => { at('outcome').textContent = 'Order archived'; });
    }, 60));
    at('next').addEventListener('click', () => { at('count').textContent = '2 of 9'; });
  </script>`;

// The second editor keeps its own document, redraws from it, and undoes edits that arrive without an input event it knows.
const richText = `<title>AINSEP rich text fixture</title>
  <div id="plain" contenteditable="true" role="textbox" aria-label="Plain editor"><p>First <strong>bold</strong> line</p></div>
  <div id="model" contenteditable="true" role="textbox" aria-label="Model editor"><p>Draft</p></div>
  <label>Plain field <input id="field" value="One"></label>
  <script>
    const editor = document.querySelector('#model');
    window.editorDocument = { blocks: ['Draft'], selected: false };
    const solid = (text) => text.replace(/\\s/g, '');
    const redraw = () => setTimeout(() => {
      editor.innerHTML = editorDocument.blocks.map((block) => '<p>' + block + '</p>').join('');
    });
    const insert = ([first, ...rest]) => {
      const { blocks, selected } = editorDocument;
      editorDocument.blocks = selected ? [first, ...rest] : [...blocks.slice(0, -1), blocks.at(-1) + first, ...rest];
      redraw();
    };
    document.addEventListener('selectionchange', () => {
      const selection = getSelection();
      const inside = editor.contains(selection.anchorNode);
      editorDocument.selected = inside && !selection.isCollapsed && solid(String(selection)) === solid(editor.textContent);
    });
    editor.addEventListener('beforeinput', (event) => {
      event.preventDefault();
      insert([event.data ?? '']);
    });
    editor.addEventListener('input', redraw);
    editor.addEventListener('paste', (event) => {
      event.preventDefault();
      const html = event.clipboardData.getData('text/html');
      const { body } = new DOMParser().parseFromString(html, 'text/html');
      insert(html ? Array.from(body.children, (block) => block.innerHTML) : event.clipboardData.getData('text/plain').split('\\n'));
    });
  </script>`;

const crossSiteForm = `<title>AINSEP cross-site form fixture</title>
  <h1>Cross-site form</h1><output id="saved"></output><iframe id="outside" title="Outside form"></iframe>
  <script>
    addEventListener('message', ({ data }) => { document.querySelector('#saved').textContent = data; });
    const outside = new URL('/outside-form', location.href);
    outside.hostname = 'localhost';
    document.querySelector('#outside').src = outside.href;
  </script>`;

// A checkout on one site with a long product list above a sandboxed card form from another site.
const sandboxedCheckout = `<title>AINSEP sandboxed checkout fixture</title>
  <h1>Large checkout</h1><output id="saved">Waiting</output>
  <ul id="items"></ul>
  <iframe id="card" title="Card form" sandbox="allow-scripts allow-forms" style="width: 500px; height: 300px"></iframe>
  <script>
    // More controls than one read of a frame returns, and far more than a small outline holds.
    document.querySelector('#items').innerHTML = Array.from({ length: 600 }, (_, index) =>
      '<li><button>Add catalogue item number ' + (index + 1) + ' to the basket</button></li>').join('');
    addEventListener('message', ({ data }) => { document.querySelector('#saved').textContent = data; });
    const inside = new URL('/sandboxed-card', location.href);
    inside.hostname = '127.0.0.1';
    document.querySelector('#card').src = inside.href;
  </script>`;

const sandboxedCardForm = `<title>AINSEP sandboxed card fixture</title>
  <label>Delivery note <input id="note"></label>
  <label>Card number <input autocomplete="cc-number"></label>
  <button type="button">Pay now</button>
  <script>
    document.querySelector('button').addEventListener('click', () => {
      parent.postMessage('Paid: ' + document.querySelector('#note').value, '*');
    });
  </script>`;

const records = `<title>AINSEP records fixture</title>
  <section id="open"><h2>Open orders</h2>
    <article class="order"><h3>Desk</h3><p class="total">$1,<b>234.50</b></p><time datetime="2026-03-05">5 March</time>
      <label><input type="checkbox" checked> Paid</label><a href="/form">Details</a><em>Fragile</em>
      <p class="card">4111 1111 <b>1111 1111</b></p></article>
    <article class="order"><h3>Lamp</h3><p class="total">On request</p><time datetime="2026-04-01">1 April</time>
      <label><input type="checkbox"> Paid</label><a href="/form">Details</a>
      <input class="card" type="password" value="Fixture secret"></article>
    <article class="order" hidden><h3>Draft</h3></article>
    <iframe title="Order help" src="/local-frame"></iframe>
  </section>
  <section id="closed"><h2>Closed orders</h2>
    <article class="order"><h3>Chair</h3><p class="total">$80</p></article>
  </section>`;

const formDialog = `<title>AINSEP form dialog fixture</title>
  <h1>Form dialog</h1>
  <p><label>Before dialog <input id="before-dialog"></label></p>
  <p><label>Watched <input id="watched" name="watched"></label></p>
  <p><label>After dialog <input id="after-dialog"></label></p>
  <p><label>Unwatched <input id="unwatched" name="unwatched"></label></p>
  <output id="watched-outcome">Waiting</output>
  <output id="unwatched-outcome">Waiting</output>
  <script>
    for (const id of ['watched', 'unwatched']) {
      document.querySelector('#' + id).addEventListener('change', () => {
        document.querySelector('#' + id + '-outcome').textContent = 'Confirm: ' + confirm('Fixture fill dialog');
      });
    }
  </script>`;

const dialogs = `<title>AINSEP dialog fixture</title>
  <button onclick="alert('Fixture alert')">Open alert</button>
  <button onclick="document.querySelector('output').value = confirm('Fixture confirm')">Open confirm</button>
  <button onclick="document.querySelector('output').value = prompt('Fixture prompt')">Open prompt</button>
  <button id="beforeunload" onclick="onbeforeunload = (event) => { event.preventDefault(); event.returnValue = true; }">Keep page open</button>
  <output></output>`;
const leasedDialogs = `<title>AINSEP dialog fixture</title>
  <button id="alert" type="button">Open fixture alert</button>
  <button id="confirm" type="button">Open fixture confirm</button>
  <button id="prompt" type="button">Open fixture prompt</button>
  <button id="pointer" type="button">Count pointer click</button>
  <button id="after" type="button">Click after dialog</button>
  <output id="outcome">Waiting</output>
  <output id="pointer-count">0</output>
  <output id="after-count">0</output>
  <script>
    const outcome = document.querySelector('#outcome');
    document.querySelector('#alert').onclick = () => {
      alert('Fixture alert');
      outcome.textContent = 'Alert closed';
    };
    document.querySelector('#confirm').onclick = () => {
      outcome.textContent = 'Confirm: ' + confirm('Fixture confirm');
    };
    document.querySelector('#prompt').onclick = () => {
      outcome.textContent = 'Prompt: ' + prompt('Fixture prompt');
    };
    window.openFixtureCaptureAlert = () => {
      alert('Fixture capture alert');
      outcome.textContent = 'Capture alert closed';
    };
    document.querySelector('#pointer').onclick = () => {
      document.querySelector('#pointer-count').textContent++;
    };
    document.querySelector('#after').onclick = () => {
      document.querySelector('#after-count').textContent++;
    };
  </script>`;

const payment = `<title>AINSEP payment fixture</title>
  <h1>Payment</h1>
  <p><label>Card number <input id="card" autocomplete="cc-number"></label></p>
  <p><label>Expiry <input id="expiry" autocomplete="cc-exp"></label></p>
  <p><label>CVC <input id="cvc" autocomplete="cc-csc"></label></p>
  <button id="pay" type="button" aria-label="Review total"><span>Pay</span> <span>now</span></button>
  <output id="payment">Waiting</output>
  <button id="delete-draft" type="button">Delete draft</button>
  <output id="draft">Draft exists</output>
  <script>
    document.querySelector('#delete-draft').onclick = () => {
      document.querySelector('#draft').textContent = 'Draft deleted';
    };
    document.querySelector('#pay').onclick = () => {
      document.querySelector('#payment').textContent = 'Payment button clicked';
    };
  </script>`;

const zoomed = `<title>AINSEP zoom fixture</title>
<style>
  html { scrollbar-width: none; }
  body { height: 2000px; margin: 0; }
  div { background: #f00; position: absolute; }
</style>
<div style="left: 40px; top: 40px; width: 80px; height: 40px" onclick="window.clicked = true"></div>
<div style="left: 100px; top: 1500px; width: 200px; height: 50px"></div>`;

const recording = `<title>AINSEP workflow fixture</title>
  <p><label>Workflow note <input id="note"></label></p>
  <p><label>Password <input id="password" type="password"></label></p>
  <button id="record-click" type="button">Mark workflow</button>
  <output id="record-result">Waiting</output>
  <script>
    document.querySelector('#record-click').onclick = () => {
      document.querySelector('#record-result').textContent = 'Workflow marked';
    };
  </script>`;

const shadow = `<title>AINSEP shadow fixture</title>
  <div id="closed" style="min-height:48px"><span slot="receipt">Slotted receipt text</span></div>
  <light-host id="light" style="display:block;margin:24px 0;height:48px">Visible</light-host>
  <div id="open"></div>
  <output id="shadow-result">Waiting</output>
  <iframe title="Shadow child frame" src="/shadow-child"></iframe>
  <script>
    for (const mode of ['open', 'closed']) {
      const host = document.getElementById(mode);
      const root = host.attachShadow({ mode });
      const button = document.createElement('button');
      button.textContent = mode === 'open' ? 'Open root button' : 'Closed root button';
      button.onclick = () => {
        document.querySelector('#shadow-result').textContent = mode + ' clicked';
      };
      root.append(button);
      if (mode === 'closed') {
        const details = document.createElement('section');
        details.innerHTML = '<h2>Closed heading</h2><slot name="receipt"></slot><a href="/next">Closed link</a>' +
          '<table aria-label="Closed table"><tr><th>Report</th><td>Quarterly figures</td></tr></table>' +
          '<label>Password <input id="password" type="password" value="not-readable"></label>' +
          '<label>Card number <input id="card-number" value="4111111111111111"></label><div id="nested"></div>';
        root.append(details);
        const inner = root.getElementById('nested').attachShadow({ mode: 'closed' });
        inner.innerHTML = '<button id="nested-go">Read nested report</button>';
      }
    }
  </script>`;

const shadowChild = `<title>Shadow child</title><div id="host"></div>
  <script>
    document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML =
      '<p>Closed child frame receipt</p><a href="/next">Child report link</a>';
  </script>`;

const partlyCovered = `<title>AINSEP partly covered fixture</title>
  <style>
    body { margin: 0; padding: 120vh 0; font: 16px/20px sans-serif; }
    .row { position: relative; width: 300px; height: 60px; }
    .fill { position: absolute; left: 0; top: 0; box-sizing: border-box; width: 300px; height: 40px; margin: 0; }
    .word { display: inline-block; width: 60px; }
  </style>
  <div class="row"><button id="wide" class="fill">Partly covered</button>
    <div style="position:absolute;left:100px;top:0;width:100px;height:40px;background:#fc0">Widget</div></div>
  <div class="row"><button id="hidden" class="fill">Fully covered</button><div class="fill" style="background:#fc0">Cover</div></div>
  <div class="row"><input id="choice" class="fill" type="checkbox"><label class="fill" style="background:#cfc" for="choice">Styled choice</label></div>
  <div style="width:200px"><span style="display:inline-block;width:130px">Lead</span><a id="wrapped" href="#wrapped"><span class="word">Wrapped</span><span class="word">link</span></a></div>
  <svg width="300" height="40"><a id="chart" href="#chart"><rect width="300" height="40" fill="#cdf"></rect><text y="24">Chart link</text></a></svg>
  <div id="band" hidden style="position:fixed;left:0;top:30vh;width:100%;height:40vh;background:#fcc">Band</div>
  <script>
    window.clicked = [];
    document.addEventListener('click', ({ target }) => window.clicked.push(target.closest('[id]')?.id ?? 'none'));
  </script>`;

// Each control behaves like a common scripted widget: suggestions from a server, a list that keeps
// only its visible rows in the page, and a calendar that turns one month at a time.
const pickers = `<title>AINSEP picker fixture</title>
  <style>
    [role=listbox], #calendar { width: 260px; border: 1px solid; background: #fff; }
    #rows { height: 100px; overflow-y: auto; }
    #space { position: relative; height: 1200px; }
    #space [role=option] { position: absolute; height: 20px; }
  </style>
  <ul><li>Home</li><li>Lisbon guide</li></ul>
  <div><input id="city" role="combobox" aria-label="City" aria-expanded="false" aria-controls="cities" autocomplete="off">
    <div id="cities" role="listbox" hidden></div></div>
  <div><button id="row" type="button" aria-haspopup="listbox">Choose a row</button>
    <div id="rows" role="listbox" hidden><div id="space"></div></div></div>
  <div><button id="departure" type="button">Departure</button>
    <div id="calendar" hidden><button id="back" type="button" aria-label="Previous month">&lt;</button>
      <b id="heading"></b><button id="next" type="button" aria-label="Next month">&gt;</button><div id="days"></div></div></div>
  <label>Birthday <input id="birthday" type="date"></label>
  <script>
    const get = (id) => document.getElementById(id);
    const option = (label, choose) => {
      const item = document.createElement('div');
      item.setAttribute('role', 'option');
      item.textContent = label;
      item.addEventListener('click', () => choose(label));
      return item;
    };

    const pickCity = (label) => { get('city').value = label; get('cities').hidden = true; };
    get('city').addEventListener('input', ({ target: { value } }) => {
      setTimeout(() => {
        if (document.activeElement !== get('city')) return;
        const names = ['Lima', 'Lisbon', 'London'].filter((name) => value && name.startsWith(value));
        get('cities').replaceChildren(...names.map((name) => option(name, pickCity)));
        get('cities').hidden = names.length === 0;
      }, 300);
    });
    get('city').addEventListener('keydown', ({ key }) => { if (key === 'Escape') get('cities').hidden = true; });

    const pickRow = (label) => { get('row').textContent = label; get('rows').hidden = true; };
    const drawRows = () => {
      const first = Math.floor(get('rows').scrollTop / 20);
      get('space').replaceChildren(...Array.from({ length: 6 }, (_, offset) => first + offset).filter((index) => index < 60).map((index) => {
        const item = option('Row ' + (index + 1), pickRow);
        item.style.top = index * 20 + 'px';
        return item;
      }));
    };
    get('rows').addEventListener('scroll', drawRows);
    get('row').addEventListener('click', () => { get('rows').hidden = !get('rows').hidden; drawRows(); });
    get('row').addEventListener('keydown', ({ key }) => { if (key === 'Escape') get('rows').hidden = true; });

    const shown = new Date(2026, 7, 1);
    const month = (options) => shown.toLocaleDateString('en-US', options);
    const pickDay = (day) => {
      get('departure').textContent = month({ month: 'short' }) + ' ' + day + ', ' + shown.getFullYear();
      get('calendar').hidden = true;
    };
    const drawMonth = () => {
      get('heading').textContent = month({ month: 'long', year: 'numeric' });
      const length = new Date(shown.getFullYear(), shown.getMonth() + 1, 0).getDate();
      get('days').replaceChildren(...Array.from({ length }, (_, index) => {
        const day = document.createElement('button');
        day.type = 'button';
        day.textContent = index + 1;
        day.disabled = index === 14;
        day.addEventListener('click', () => pickDay(index + 1));
        return day;
      }));
    };
    const turn = (step) => { shown.setMonth(shown.getMonth() + step); drawMonth(); };
    get('back').addEventListener('click', () => turn(-1));
    get('next').addEventListener('click', () => turn(1));
    get('departure').addEventListener('click', () => { get('calendar').hidden = false; drawMonth(); });
    get('departure').addEventListener('keydown', ({ key }) => { if (key === 'Escape') get('calendar').hidden = true; });
  </script>`;

function identityPage(label, extra = '') {
  return `<title>AINSEP identity fixture</title>
    <section id="controls"><button id="identity-target" type="button">${label}</button></section>
    <output id="identity-clicks">0</output>
    ${extra}
    <script>
      let target = document.querySelector('#identity-target');
      const controls = document.querySelector('#controls');
      const clicks = document.querySelector('#identity-clicks');
      const count = () => { clicks.textContent++; };
      target.addEventListener('click', count);
      window.identityFixture = {
        replace() {
          const replacement = target.cloneNode(true);
          replacement.addEventListener('click', count);
          target.replaceWith(replacement);
          target = replacement;
        },
        detach() { target.remove(); },
        reattach() { controls.append(target); },
      };
  </script>`;
}

const pageDownload = `<title>AINSEP download fixture</title>
  <a id="download-link" href="/attachment-download.txt">Download fixture file</a>
  <button id="download-script" type="button">Download fixture script</button>
  <form method="post" action="/attachment-report"><button id="download-submit" type="submit">Export fixture report</button></form>
  <button id="download-both" type="button">Download two files</button>
  <script>
    const startDownload = (path) => {
      const link = document.createElement('a');
      link.href = path;
      document.body.append(link);
      link.click();
      link.remove();
    };
    document.querySelector('#download-script').onclick = () => startDownload('/attachment-script.txt');
    document.querySelector('#download-both').onclick = () => {
      startDownload('/attachment-download.txt?first');
      // Let the first download register before the competing one, so both fall inside the watch window.
      setTimeout(() => startDownload('/attachment-second.txt'), 100);
    };
  </script>`;

const delayedLink = `<title>AINSEP delayed link fixture</title>
  <a id="delayed-link" href="/next">Open the next fixture</a>
  <script>
    document.querySelector('#delayed-link').onclick = (event) => {
      event.preventDefault();
      // Let the click handler finish before starting navigation.
      setTimeout(() => { location.href = '/next'; }, 100);
    };
  </script>`;

const popupOpener = `<title>AINSEP popup opener</title>
  <button id="open-popup" type="button">Open popup fixture</button>
  <a id="open-tab" href="/next" target="_blank" rel="opener">Open fixture in a new tab</a>
  <script>
    document.querySelector('#open-popup').onclick = () => {
      const target = new URL('/popup-target', location.href);
      target.hostname = 'localhost';
      window.open(target, 'fixture-popup', 'popup,width=520,height=420');
    };
  </script>`;

const formRedirect = `<title>AINSEP form redirect fixture</title>
  <form action="/redirect" method="get">
    <p><label>Fixture query <input name="q" value="fixture"></label></p>
    <button id="send" type="submit">Send fixture form</button>
  </form>`;

const toolInput = `<title>Tool input fixture</title><h1>Fixture input controls</h1>
  <p><label>Delivery <select><option value="slow">Standard</option><option value="fast">Express</option></select></label></p>
  <p><label>Updates <input type="checkbox" id="updates"></label></p>
  <p><label>Text entry <input id="entry"></label></p>
  <p><label>Autocomplete <input id="autocomplete" autocomplete="off"></label></p>
  <output id="autokeys"></output><output id="autovalue"></output><output id="suggestion"></output>
  <p><label>Follow-up <input id="follow-up"></label></p>
  <p><label>Secret <input id="secret" type="password"></label></p>
  <p><label>Fixture upload <input type="file"></label></p>
  <p><button id="choose" type="button">Fixture chooser</button> <output id="chosen">none</output>
    <input id="chooser-input" type="file" hidden></p>
  <p><button id="choose-detached" type="button">Detached chooser</button> <output id="chosen-detached">none</output></p>
  <div id="file-zone" aria-label="File zone" style="position: relative; height: 40px">Drop files here
    <div id="file-overlay" style="position: absolute; inset: 0" hidden>Release to upload</div></div>
  <output id="zone-files">none</output>
  <div id="inert-zone" aria-label="Inert zone" style="height: 40px">Not a drop area</div>
  <button id="press" type="button">Dispatch key</button><output id="pressed"></output>
  <button id="target" type="button">Pointer target</button><output id="clicks">0</output>
  <p><button draggable="true" id="drag" type="button">Drag source</button>
  <button id="drop" type="button" style="margin-left: 120px">Drop target</button>
  <output id="dropped"></output></p>
  <script>
    const autocomplete = document.querySelector('#autocomplete');
    const pressedCharacters = [];
    autocomplete.onkeydown = event => {
      if (event.key.length !== 1) return;
      pressedCharacters.push(event.key);
      document.querySelector('#autokeys').value = pressedCharacters.join('');
      document.querySelector('#suggestion').value = autocomplete.value + event.key === 'ap' ? 'apple' : '';
      if (event.key === 'b') setTimeout(() => document.querySelector('#follow-up').focus(), 0);
    };
    autocomplete.oninput = () => { document.querySelector('#autovalue').value = autocomplete.value; };
    document.querySelector('#press').onkeydown = event => { document.querySelector('#pressed').value = event.key; };
    document.querySelector('#target').onclick = () => { document.querySelector('#clicks').value++; };
    document.querySelector('#drag').ondragstart = event => { event.dataTransfer.setData('text/plain', 'fixture card'); };
    document.querySelector('#drop').ondragover = event => { event.preventDefault(); };
    document.querySelector('#drop').ondrop = event => {
      event.preventDefault();
      document.querySelector('#dropped').value = event.dataTransfer.getData('text/plain');
    };
    const overlay = document.querySelector('#file-overlay');
    // Show the overlay in a later task, as pages that render on a state change do.
    document.querySelector('#file-zone').ondragenter = () => setTimeout(() => { overlay.hidden = false; });
    overlay.ondragover = event => { event.preventDefault(); };
    overlay.ondrop = async event => {
      event.preventDefault();
      overlay.hidden = true;
      const files = [...event.dataTransfer.files];
      const real = event.dataTransfer.types.includes('Files') && files.every(file => file instanceof File);
      const texts = await Promise.all(files.map(async file => file.name + ':' + file.type + ':' + await file.text()));
      document.querySelector('#zone-files').textContent = real + '|' + texts.join('|');
    };
    document.querySelector('#inert-zone').ondrop = () => { document.querySelector('#zone-files').textContent = 'inert'; };
    const watchChooser = (field, output) => {
      field.oninput = () => { output.dataset.input = 'yes'; };
      field.onchange = async () => {
        output.dataset.change = 'yes';
        output.dataset.connected = field.isConnected;
        output.textContent = field.files[0].name + ':' + await field.files[0].text();
      };
    };
    watchChooser(document.querySelector('#chooser-input'), document.querySelector('#chosen'));
    document.querySelector('#choose').onclick = () => document.querySelector('#chooser-input').click();
    document.querySelector('#choose-detached').onclick = () => {
      const field = document.createElement('input');
      field.type = 'file';
      watchChooser(field, document.querySelector('#chosen-detached'));
      field.click();
    };
  </script>`;

export const downloadContent = 'AINSEP controlled fixture bytes';
export const pageDownloadContent = 'AINSEP page-started download bytes';
export const scriptDownloadContent = 'AINSEP scripted download bytes';
export const concurrentDownloadContent = 'AINSEP concurrent download bytes';
export const reportDownloadContent = 'AINSEP posted report bytes';
export const downloadResults = JSON.stringify([
  { name: 'alpha', size: 2 },
  { name: 'beta', size: 1 },
]);

const pages = new Map([
  ['/library-first', '<title>Library fixture first</title><p>First library entry</p>'],
  ['/library-second', '<title>Library fixture second</title><p>Second library entry</p>'],
  [
    '/workflow-record-fixture',
    `<title>Workflow recording fixture</title>
    <button id="prepare" onclick="this.textContent = 'Prepared'">Prepare report</button>
    <label>Report note <input id="record-note" oninput="sessionStorage.setItem('record-note', this.value)"></label>`,
  ],
  ['/virtual-authenticator', '<title>Virtual authenticator fixture</title><h1>Passkey test application</h1>'],
  [
    '/performance-trace',
    '<title>Performance fixture</title><button onclick="window.performWork()">Run performance task</button><div id="items">Performance fixture</div><script src="/performance-fixture.js"></script>',
  ],
  [
    '/emulation',
    '<title>Device fixture</title><meta name="viewport" content="width=device-width, initial-scale=1"><label>Device input <input id="device-input"></label>',
  ],
  ['/logpoints', '<title>Logpoints</title><script src="/logpoint-fixture.js"></script>'],
  ['/popup-opener', popupOpener],
  ['/popup-target', home],
  ['/form-redirect', formRedirect],
  [
    '/wait-conditions',
    '<title>AINSEP wait fixture</title><button id="late-control" hidden disabled>Late control</button><a href="/next">Navigate</a>',
  ],
  [
    '/split-text',
    `<title>AINSEP split text fixture</title>
  <p>Hello <b>Ann</b>, order <b>#</b><i>1</i> is confirmed</p>
  <p>First block</p><p>second block</p>
  <iframe id="outside" title="Outside frame"></iframe>
  <iframe id="written" title="Written frame" srcdoc="<p>Written <b>inside</b> the page</p>"></iframe>
  <iframe id="blank" title="Blank frame"></iframe>
  <iframe title="Hidden frame" style="display:none" srcdoc="<p>Text nobody sees</p>"></iframe>`,
  ],
  // The last two frames cover a frame that its page fills later and one that is closed to its page.
  [
    '/blank-frames',
    `<title>AINSEP blank frame fixture</title>
  <iframe id="written" title="Written form"
    srcdoc="<label>Written name <input id=name></label><button onclick='this.textContent=&quot;Form sent&quot;'>Send written form</button>"></iframe>
  <iframe id="editor" title="Editor frame"></iframe>
  <iframe id="sandboxed" title="Sandboxed frame" sandbox="allow-scripts"
    srcdoc="<button onclick='this.textContent=&quot;Sandbox answered&quot;'>Ask the sandbox</button>"></iframe>
  <script>
    const written = document.querySelector('#editor').contentDocument;
    written.open();
    written.write('<body contenteditable="true" role="textbox" aria-label="Frame editor"><br></body>');
    written.close();
  </script>`,
  ],
  [
    '/markdown',
    `<title>AINSEP Markdown fixture</title>
  <nav>Menu outside the main content</nav>
  <main>
    <h1>Shipping guide</h1>
    <p>Read the <a href="/next">delivery terms</a> <b>before</b> you order.</p>
    <ol><li>Choose a size</li><li>Pay<ul><li>Card</li><li>Invoice</li></ul></li></ol>
    <table><thead><tr><th>Size</th><th>Price</th></tr></thead>
      <tbody><tr><td>Small</td><td>4 | 5</td></tr><tr><td>Large</td><td>9</td></tr></tbody></table>
    <pre><code class="language-sh">ship --size small\n  --fast</code></pre>
    <p><img alt="A red parcel" src="/parcel.png"></p>
    <p style="display:none">Text nobody sees</p>
    <label hidden>Note <input value="A typed value"></label>
    <div id="component"></div>
  </main>
  <iframe title="Opening hours" srcdoc="<h2>Opening hours</h2><p>Monday to <em>Friday</em></p>"></iframe>
  <script>
    const root = document.querySelector('#component').attachShadow({ mode: 'open' });
    root.append(Object.assign(document.createElement('p'), { textContent: 'Shown by a component' }));
  </script>`,
  ],
  [
    '/sparse',
    '<title>Example</title><div><h1>Example</h1><p>This page is for examples.</p><p><a href="/next">More information</a></p></div>',
  ],
  [
    '/report',
    `<title>Quarterly report</title><style>h2 { break-before: page }</style><h1>Quarterly report</h1>
  <p>The office café offers “regulars” a menu that is long enough to need more than one line on the printed page, whatever its size.</p>
  <table><tr><th>City</th><th>Sales</th></tr><tr><td>Zürich</td><td>1,204</td></tr></table>
  <h2>Closing notes</h2><p>The end.</p>`,
  ],
  ['/split-frame', '<p>Payment <b>accepted</b></p>'],
  ['/wait-destination', '<title>AINSEP destination fixture</title><button id="arrived">Arrived</button>'],
  [
    '/wait-locator',
    `<title>AINSEP locator fixture</title>
  <button id="static-control" type="button">Static fixture control</button>
  <div id="host"></div>
  <iframe id="late-frame" title="Late frame" src="/late-frame"></iframe>
  <script>
    setTimeout(() => {
      const control = document.createElement('button');
      control.id = 'late-control';
      control.textContent = 'Late fixture control';
      document.querySelector('#host').append(control);
    }, 300);
  </script>`,
  ],
  [
    '/late-frame',
    `<title>AINSEP late frame</title>
  <script>
    setTimeout(() => {
      const control = document.createElement('button');
      control.id = 'frame-control';
      control.textContent = 'Frame fixture control';
      document.body.append(control);
    }, 400);
  </script>`,
  ],
  ['/tool-input', toolInput],
  ['/page-download', pageDownload],
  ['/delayed-link', delayedLink],
  ['/', home],
  ['/form', form],
  ['/hold', hold],
  ['/mouse-buttons', mouseButtons],
  ['/dismiss', dismissFixture],
  [
    '/large-private',
    `<title>Large private fixture</title><style>
      body { margin: 8px; font: 16px monospace }
      #fields { display: grid; grid-template-columns: repeat(3, 104px); gap: 8px }
      [data-private], [data-public] { background: red; color: black }
      #fields > * { box-sizing: border-box; width: 104px; height: 26px }
      #public { width: 104px; height: 24px; margin-top: 8px }
      #fields iframe { border: 0 }
    </style><div id="fields">
      <input data-private="password" type="password" value="fixture value">
      <input data-public="text field" value="fixture text">
      <input data-public="file field" type="file">
      <textarea data-public="text area">fixture text</textarea>
      <select data-public="select"><option>fixture option</option></select>
      <div data-public="editable field" contenteditable>fixture text</div>
      <input data-private="card number in a plain field" value="4111111111111111">
      <button aria-label="API key">Open</button>
      <iframe data-private="password in a frame" srcdoc="<style>body { margin: 0 } input { box-sizing: border-box; width: 104px; height: 26px; border: 0; background: red }</style><input type=password>"></iframe>
      <iframe data-public="frame without secrets" srcdoc="<style>body { margin: 0 } button { width: 104px; height: 26px; background: red }</style><button>Frame preview</button>"></iframe>
      <canvas></canvas>
    </div>
    <p><span data-private="card first half" data-text>4111 1111 </span><span data-private="card second half" data-text>1111 1111</span></p>
    <p><span data-private="token" data-text>Bearer abcdefghijklmno</span></p>
    <div id="public" data-public="text">Ordinary</div>
    <script>
      for (let i = 0; i < 30_000; i++) document.body.append(Object.assign(document.createElement('p'), { textContent: 'Row ' + i }));
    </script>`,
  ],
  [
    '/dismiss-stalled',
    `<title>Slow embedded frame</title><script>
    addEventListener('message', ({ data, source }) => {
      if (data !== 'stall') return;
      source.postMessage('stalling', '*');
      // Keep the cross-site renderer busy longer than the scan deadline, with a finite fallback if removal fails.
      const until = performance.now() + 6500;
      while (performance.now() < until) { /* Simulate a frame whose event loop stopped answering. */ }
    });
  </script>`,
  ],
  [
    '/stop-pointer-frame',
    `<title>Cross-site pointer fixture</title><style>body { margin: 0 } button { width: 120px; height: 80px }</style>
    <button id="pick">Capture pointer</button><script>
      const target = document.getElementById('pick');
      target.onpointerdown = event => {
        target.setPointerCapture(event.pointerId);
        parent.postMessage({ pointerReport: 'down', buttons: event.buttons }, '*');
      };
      target.onpointerup = event => parent.postMessage({ pointerReport: 'up', buttons: event.buttons }, '*');
      target.onlostpointercapture = event => parent.postMessage({ pointerReport: 'lost', buttons: event.buttons }, '*');
      target.onpointermove = event => parent.postMessage({ pointerReport: 'move', buttons: event.buttons }, '*');
      target.onclick = () => parent.postMessage({ pointerReport: 'click' }, '*');
    </script>`,
  ],
  [
    '/rendered-page-text',
    '<title>Rendered text</title><main><div>One      <span>two</span><br><br>Three</div><p>Paragraph</p><pre>  first\n    second  </pre></main>',
  ],
  [
    '/visual-diff',
    `<title>Screenshot differences</title>
    <style>body { margin:0; background:white } #box { position:absolute; left:64px; top:48px; width:64px; height:32px; background:#106080 }
      #secret { position:absolute; left:64px; top:130px; width:100px; }</style>
    <div role="button" aria-label="Changed panel" id="box"></div>
    <input id="secret" type="password" value="old-value">
    <script>
      globalThis.diffClicked = false;
      document.querySelector('#box').onclick = () => { diffClicked = true; };
    </script>`,
  ],
  ['/signed-in-fetch', '<title>Disposable session</title><p>Reports signed in</p>'],
  [
    '/fetch-html',
    '<main><h1>Report overview</h1><dialog hidden>Hidden account info</dialog><a href="/next">Next report</a><input value="do-not-return"></main>',
  ],
  [
    '/site-tools',
    `<title>Site tools</title>
    <iframe id="tool-child" title="Invoice lookup" src="/site-tools-child"></iframe>
    <form toolname="survey" tooldescription="Send an example survey" action="/next">
      <input name="feedback" required><button type="submit">Send</button>
    </form>
    <script>
      globalThis.toolsReady = (async () => {
        const context = document.modelContext;
        if (typeof context?.registerTool !== 'function' || typeof context?.getTools !== 'function') return false;
        if (typeof context.executeTool !== 'function' && typeof globalThis.Tool?.prototype?.execute !== 'function') return false;
        const registration = new AbortController();
        await context.registerTool({
          name: 'findInvoice', description: 'Find one invoice',
          inputSchema: { type: 'object', properties: { number: { type: 'string' } } },
          execute: async ({ number }) => ({ number, password: 'fixture-value' }),
        }, { signal: registration.signal });
        globalThis.unregisterFixtureTool = () => registration.abort();
        return true;
      })();
    </script>`,
  ],
  [
    '/site-tools-child',
    `<title>Invoice lookup frame</title><button type="button">Child invoice lookup</button>
    <script>
      const context = document.modelContext;
      globalThis.toolsReady = typeof context?.registerTool === 'function' && context.registerTool({
        name: 'findChildInvoice', description: 'Find an invoice from the frame',
        inputSchema: { type: 'object' }, execute: () => ({ source: 'frame' }),
      });
    </script>`,
  ],
  ['/dismiss-child', dismissChild],
  ['/type-enter', typeEnter],
  ['/type-enter-results?q=orchids', '<title>Search results</title><h1>Orchid results</h1>'],
  [
    '/batch-page-tools',
    `<title>Batch page tools</title>
      <form>
        <label>Account <input id="account"></label>
        <label><input id="updates" type="checkbox"> Updates</label>
        <button type="button" id="publish">Publish report</button>
      </form>
      <main><h1>Batch report</h1><p id="report">Waiting to publish</p></main>
      <script>
        document.querySelector('#publish').onclick = () => {
          document.querySelector('#report').textContent = 'Batch report published';
        };
      </script>`,
  ],
  ['/late-download', '<title>Late download</title><a href="/late-download-landing">Prepare late report</a>'],
  [
    '/late-download-landing',
    `<title>Late download landing</title>
    <p>Preparing the report</p>
    <script>
      // Let the original click receipt finish before starting a browser download from this document.
      setTimeout(() => {
        const link = document.createElement('a');
        link.href = '/late-download-report';
        document.body.append(link);
        link.click();
      }, 2200);
    </script>`,
  ],
  ['/form-dialog', formDialog],
  ['/records', records],
  ['/scrolling-lists', scrollingLists],
  ['/rich-text', richText],
  ['/parity', parity],
  ['/selector-frames', '<title>Selectors</title><iframe src="/local-frame"></iframe><input type="password">'],
  [
    '/site-icon',
    '<title>Site icon fixture</title><link rel="icon" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGMwTdr2nxLMMGrAqAGjBgwXAwBQ90wfh/hBvwAAAABJRU5ErkJggg=="><h1>Site icon</h1>',
  ],
  ['/local-frame', '<button>Local frame action</button>'],
  [
    '/startup-network-frame',
    `<script>
    fetch('/network-har?mode=startup-frame').then(response => response.text()).then(() => parent.postMessage('startup-frame', '*'));
  </script>`,
  ],
  ['/send-to-agent', '<title>Send to agent</title><iframe id="share-frame" src="/send-to-agent-frame"></iframe>'],
  [
    '/send-to-agent-frame',
    `<title>Page sharing frame</title>
    <section id="share-text"><p>Quarterly <em>report</em></p><p>Card: 4111 <b>1111</b> 1111 1111</p></section>
    <div style="position:fixed;inset:0;display:grid;place-items:center;pointer-events:none">
      <button style="pointer-events:auto">Download report</button>
    </div>`,
  ],
  [
    '/network-frame',
    `<script>
    window.addEventListener('message', async ({ source, origin, data }) => {
      const result = await fetch(data.url, data.options).then(response => response.json());
      source.postMessage(result, origin);
    });
  </script>`,
  ],
  ['/outside-frame', '<button>Outside frame action</button>'],
  ['/cross-site-form', crossSiteForm],
  ['/sandboxed-checkout', sandboxedCheckout],
  ['/sandboxed-card', sandboxedCardForm],
  [
    '/outside-form',
    `<title>Outside form</title><label>Outside note <input id="outside-note"></label><button id="outside-save">Save outside note</button>
  <script>
    document.querySelector('#outside-save').addEventListener('click', () => {
      parent.postMessage(document.querySelector('#outside-note').value, '*');
    });
  </script>`,
  ],
  ['/dialogs', dialogs],
  [
    '/login',
    '<title>Fixture sign-in</title><h1>Sign in</h1><label>Password <input type="password"></label><a id="signed-in" href="/signed-in">Finish fixture sign-in</a>',
  ],
  ['/signed-in', '<title>Fixture account</title><h1>Welcome to the fixture account</h1><button>Sign out</button>'],
  [
    '/record',
    '<title>Recording fixture</title><body style="margin:0;background:#0033ff;min-height:100vh"><button style="position:absolute;left:50%;top:48px;transform:translateX(-50%)" id="marker">Marker</button>',
  ],
  ['/next', '<title>AINSEP next fixture</title><h1>Next fixture page</h1><a href="/">Back to fixture</a>'],
  ['/leased-dialogs', leasedDialogs],
  ['/payment', payment],
  ['/recording', recording],
  ['/zoomed', zoomed],
  ['/shadow', shadow],
  ['/shadow-child', shadowChild],
  [
    '/evaluate-ref',
    `<title>Ref script</title>
    <button id="first">Product</button><button id="second">Product</button>
    <label>Password <input id="password" type="password" value="fixture"></label>
    <iframe title="Ref child" src="/evaluate-child"></iframe>`,
  ],
  [
    '/element-style',
    `<title>Element styles</title>
    <style>#move { display: inline-flex; color: rgb(12, 34, 56); --theme: cobalt; }
      #move::before { content: 'Preview'; font-size: 16px; }</style>
    <button id="move">Move me</button><output id="out">Waiting</output><div id="host"></div>
    <iframe title="Style child" src="/element-style-child"></iframe>
    <script>
      document.getElementById('move').onclick = () => document.getElementById('out').textContent = 'Clicked';
      document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML =
        '<button id="shadow-style" style="color: rgb(80, 24, 90)">Styled component</button>';
    </script>`,
  ],
  [
    '/element-style-child',
    '<title>Style frame</title><button id="frame-style" style="font-size:19px">Styled child</button>',
  ],
  ['/evaluate-child', '<title>Child ref script</title><button id="child">Product</button>'],
  ['/evaluate-csp', '<title>Script policy</title><button id="provided">Run script</button>'],
  ['/partly-covered', partlyCovered],
  ['/pickers', pickers],
  [
    '/identity',
    identityPage('Main identity button', '<iframe id="child" src="/identity-frame" title="Identity frame"></iframe>'),
  ],
  ['/action-changes', actionChanges],
  ['/identity-frame', identityPage('Frame identity button')],
]);

function serveNetworkDetails(request, response) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Fixture',
  };
  if (request.method === 'OPTIONS') {
    response.writeHead(204, headers).end();
    return;
  }
  request.resume();
  response
    .writeHead(200, {
      ...headers,
      'Content-Type': 'application/json',
      'X-Fixture-Response': 'trace-result',
      'Set-Cookie': 'fixture=mock-cookie-value; Path=/',
      // Unlike Set-Cookie, every browser reports this sensitive header to the extension.
      'X-Fixture-Secret': 'mock-header-secret',
    })
    .end(JSON.stringify({ result: 'trace-result', token: 'mock-response-token' }));
}

function serveNetworkHar(request, response) {
  const url = new URL(request.url, 'http://fixture.test');
  const mode = url.searchParams.get('mode');
  if (mode === 'redirect') {
    response.writeHead(307, { Location: '/network-har?mode=form&token=mock-redirect-token' }).end();
    return;
  }
  if (mode === 'abort') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).write('{"open":');
    return;
  }
  const body = mode === 'large' ? { text: 'x'.repeat(100_000) } : { result: 'har-fixture' };
  request.resume();
  response.writeHead(mode === 'missing' ? 404 : 200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

const redirects = new Map([
  ['/redirect', '/next'],
  ['/redirect-middle', '/wait-destination'],
]);

function serveTimedRoute(request, response) {
  if (request.method !== 'GET') return false;
  const destination = redirects.get(request.url?.split('?')[0]); // A form submission adds a query.
  if (destination) {
    response.writeHead(302, { Location: destination }).end();
    return true;
  }
  if (request.url === '/events') {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('data: ready\n\n');
    return true; // The stream stays open until the page or fixture closes.
  }
  if (request.url === '/held') return true; // A long poll with no news never gets a reply.
  if (request.url !== '/delayed') return false;
  // Let the scenario enter its network wait while this request is still outstanding.
  setTimeout(() => response.writeHead(200).end('delayed response'), 900);
  return true;
}

const sockets = new Set(); // An upgraded socket leaves the server's own connection list.
const socketSalt = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'; // RFC 6455 requires this value in the handshake.

function acceptSocket({ headers }, socket) {
  sockets.add(socket.on('error', () => {}).on('close', () => sockets.delete(socket)));
  const accept = createHash('sha1')
    .update(headers['sec-websocket-key'] + socketSalt)
    .digest('base64');
  const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
  socket.write([...lines, `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
}

function attachment(response, filename, content) {
  response
    .writeHead(200, {
      'Content-Type': 'text/plain',
      'Content-Disposition': `attachment; filename="${filename}"`,
    })
    .end(content);
  return true;
}

const inlineDownloads = new Map([
  ['/fixture-download.txt', { type: 'text/plain', content: downloadContent }],
  ['/fixture-results.json', { type: 'application/json', content: downloadResults }],
]);

const attachmentDownloads = new Map([
  ['/attachment-download.txt', ['page-download.txt', pageDownloadContent]],
  ['/attachment-script.txt', ['script-download.txt', scriptDownloadContent]],
  ['/attachment-second.txt', ['second-download.txt', concurrentDownloadContent]],
  ['/late-download-report', ['late-report.txt', reportDownloadContent]],
]);

function serveDownload(request, response, download) {
  const { method } = request;
  const path = request.url?.split('?')[0];
  const inline = method === 'GET' && inlineDownloads.get(path);
  if (inline) return response.writeHead(200, { 'Content-Type': inline.type }).end(inline.content);
  const attached = method === 'GET' && attachmentDownloads.get(path);
  if (attached) return attachment(response, ...attached);
  if (method === 'POST' && path === '/attachment-report') {
    request.resume();
    return attachment(response, 'fixture-report.txt', reportDownloadContent);
  }
  if (method !== 'GET' || path !== '/slow-download.txt') return false;
  serveSlowDownload(response, download);
  return true;
}

function serveSlowDownload(response, download) {
  response.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': Buffer.byteLength(downloadContent),
  });
  response.write(downloadContent.slice(0, -1));
  void download.promise.then(() => response.end(downloadContent.slice(-1)));
}

const workerConsoleScript = `
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (new URL(event.request.url).pathname !== '/worker-console-marker') return;
  console.info('worker-console-marker', new URL(event.request.url).searchParams.get('label') ?? '');
  event.respondWith(new Response('worker-served'));
});
`;

const logpointScript = `window.fixtureLogpoint = (value, source = 'page-source', values = 'page-values') => {
  debugger;
  return value + 1;
};
window.fixtureEvalBlocked = (() => {
  try { eval('true'); return false; }
  catch (error) { return error instanceof EvalError; }
})();`;

const performanceScript = `
window.performWork = () => {
  const deadline = performance.now() + 80;
  while (performance.now() < deadline) {}
  document.getElementById('items').style.marginTop = '60px';
  performance.mark('fixture-work');
};
`;

const developerScripts = new Map([
  ['/worker-console.js', workerConsoleScript],
  ['/performance-fixture.js', performanceScript],
  ['/logpoint-fixture.js', logpointScript],
]);

function serveNetworkFixture({ request, response }, routes) {
  const path = request.url?.split('?')[0];
  if (path === '/network-details') return (serveNetworkDetails(request, response), true);
  if (path === '/network-har') return (serveNetworkHar(request, response), true);
  if (developerScripts.has(path)) {
    response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(developerScripts.get(path));
    return true;
  }
  if (path === '/network-route-counter') return (response.end(String(routes.requests)), true);
  if (path !== '/network-route') return false;
  routes.requests++;
  response.writeHead(202, { 'Content-Type': 'text/plain' }).end('upstream');
  return true;
}

function signedInReport(request, response) {
  const signedIn = request.headers.cookie?.includes('fixture_session=active');
  return response
    .writeHead(signedIn ? 200 : 401, { 'Content-Type': 'application/json' })
    .end(
      JSON.stringify(
        signedIn ? { status: 'ready', count: 42, accessToken: 'disposable-secret' } : { status: 'signed out' },
      ),
    );
}

function servePage(request, response) {
  const body = pages.get(request.url);
  if (request.url === '/signed-in-fetch')
    response.setHeader('Set-Cookie', 'fixture_session=active; Path=/; HttpOnly; SameSite=Lax');
  if (request.url === '/private-report') return signedInReport(request, response);
  if (request.url === '/evaluate-csp' || request.url === '/logpoints')
    response.setHeader('Content-Security-Policy', "script-src 'self'");
  // The header gives the document an opaque origin even when it is opened without a sandboxed iframe.
  if (request.url === '/sandboxed-card')
    response.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms');
  if (request.method !== 'GET' || !body) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8">${body}</html>`);
}

export async function startFixture(runtime, handler) {
  runtime.signal.throwIfAborted();
  const model = { handle: undefined };
  const documents = new Map(); // Paths and the bytes of PDF files that a scenario adds.
  const download = Promise.withResolvers();
  const routes = { requests: 0 };
  const report = { ready: false };
  const server = createServer((request, response) => {
    // A caller with its own page replaces every scenario route.
    if (handler) return handler(request, response);
    if (serveNetworkFixture({ request, response }, routes)) return;
    if (request.url === '/reports') {
      return response
        .writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
        .end(report.ready ? '<p>Ready to download</p>' : '<p>Report pending</p>');
    }
    if (serveDownload(request, response, download)) return;
    if (request.url === '/mock-model' && model.handle) return model.handle(request, response);
    if (serveTimedRoute(request, response)) return;
    if (documents.has(request.url)) {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      return response.end(documents.get(request.url));
    }
    return servePage(request, response);
  });
  server.on('upgrade', acceptSocket);
  runtime.defer(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: runtime.signal });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: (path) => new URL(path, origin).href,
    model,
    documents,
    setReportReady: (ready) => {
      report.ready = ready;
    },
    finishDownload: download.resolve,
    // The alternate loopback hostname exercises a different site without contacting an external server.
    otherUrl: (path) => new URL(path, `http://localhost:${server.address().port}`).href,
  };
}
