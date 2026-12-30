
  const pickerOptions = '[role=option], [role=menuitemradio], [role=menuitemcheckbox], [role=menuitem], [role=treeitem]';
  // Some calendars draw their arrows as plain elements that only a class name identifies.
  const pickerControls = 'button, a, [role=button], [class*=next], [class*=prev]';
  const pickerChosen = '[aria-selected=true], [aria-checked=true], [aria-pressed=true]';

  // Opens a scripted dropdown or calendar. The controller reads what appears and chooses in further steps.
  function openPicker(el) {
    if (operation.date && el instanceof HTMLInputElement && el.type === 'date' && !el.readOnly) return setNativeDate(el);
    const { options: choices, rows, days } = pickerItems();
    const expanded = el.getAttribute('aria-expanded') === 'true';
    const inline = [...choices, ...days].some((item) => containsComposed(el, item));
    const state = {
      el, items: [], text: fieldText(el), focus: deepActiveElement(),
      // Only what appears after the press belongs to the control, unless it was open before.
      known: new Set(expanded ? [] : [...choices, ...rows, ...days]),
    };
    globalThis.__ainsepPicker = state;
    if (expanded || inline || dateSegments(el).length) return { picker: true };
    state.last = JSON.stringify(pickerView(state));
    pressItem(el);
    return { picker: true };
  }

  function setNativeDate(el) {
    const verify = setFillText(el, operation.date);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const verified = verify();
    return { dispatched: true, verified, observed: verified ? 'The field holds the date.' : 'The field does not accept this date.' };
  }

  // A day of the month from 1 to 31, with or without a leading zero.
  const dayPattern = /^\s*(?:0?[1-9]|[12]\d|3[01])\s*$/;

  function dayNumber(day) {
    // A cell can also hold a price or a marker, so read only the text that is a day.
    return Number(Array.from(day.childNodes).find((node) => node.nodeType === 3 && dayPattern.test(node.nodeValue)).nodeValue);
  }

  function pickerItems() {
    const found = { options: [], rows: [], days: [] };
    for (const { node } of walkTree(documentRoot)) {
      // Days are found by their text nodes, because calendars use many different elements for them.
      if (node.nodeType === 3) {
        if (dayText(node)) found.days.push(composedParent(node));
      } else if (node instanceof HTMLElement && node.matches(`${pickerOptions}, li`) && visible(node)) {
        (node.matches(pickerOptions) ? found.options : found.rows).push(node);
      }
    }
    return found;
  }

  function dayText(node) {
    if (!dayPattern.test(node.nodeValue)) return false;
    const parent = composedParent(node);
    // Row headers hold week numbers.
    return parent instanceof HTMLElement && !closestComposed(parent, 'th, [role=rowheader], [role=columnheader]') && visible(parent);
  }

  function pickerRoots(el) {
    const owners = [el, closestComposed(el, '[role=combobox]'), el.querySelector('[aria-controls], [aria-owns]')].filter(Boolean);
    const ids = owners.flatMap((owner) => ['aria-controls', 'aria-owns'].map((name) => owner.getAttribute(name)));
    // The IDs in these attributes are separated by spaces.
    const popups = ids.filter(Boolean).flatMap((value) => value.trim().split(/\s+/)).map((id) => el.getRootNode().getElementById?.(id));
    return [el, ...popups.filter(Boolean)];
  }

  function pickerView(state) {
    const { el, known } = state;
    state.items = [];
    const roots = pickerRoots(el);
    const related = (item) => !known.has(item) || roots.some((root) => containsComposed(root, item));
    const found = pickerItems();
    const calendars = pickerCalendars(state, found.days.filter(related));
    const choices = found.options.filter(related);
    // Older widgets use plain list items as their options.
    const shown = choices.length || calendars.length ? choices : found.rows.filter(related);
    return {
      options: shown.map((item) => ({
        index: pickerItem(state, item), label: clean(labelText(item)) || label(item),
        selected: item.matches(pickerChosen), disabled: pickerDisabled(item),
      })),
      calendars,
      segments: dateSegments(el).map((item) => ({
        index: pickerItem(state, item), max: Number(item.getAttribute('aria-valuemax')),
      })),
      writable: writable(el), hint: el.getAttribute('placeholder') ?? '', text: fieldText(el),
      lang: document.documentElement.lang,
    };
  }

  function pickerItem({ items }, item) {
    return items.push(item) - 1;
  }

  function pickerDisabled(item) {
    // Calendar libraries mark days they do not offer with a class such as "day-disabled".
    return disabled(item) || Boolean(item.closest(':disabled')) || [item, item.parentElement].some((el) => /(?:^|[\s_-])disabled(?:\s|$)/.test(el?.className));
  }

  function fieldText(el) {
    // A button also has a value, which is not the text it shows.
    return clean(el.matches('input, textarea') ? el.value : labelText(el));
  }

  // A date field made of separate month, day and year parts.
  function dateSegments(el) {
    if (!operation.date) return [];
    const group = el.matches('[role=spinbutton]') ? el.closest('[role=group]') ?? el.parentElement : el;
    return [...group.querySelectorAll('[role=spinbutton][aria-valuemax]')].filter(visible);
  }

  // A month has at least 28 numbered days, so the smallest element that holds 28 of them is its calendar.
  const shortestMonth = 28;

  function pickerCalendars(state, days) {
    const counts = new Map();
    for (const day of days) {
      for (let box = day; box; box = composedParent(box)) counts.set(box, (counts.get(box) ?? 0) + 1);
    }
    const groups = new Map();
    for (const day of days) {
      let box = day;
      while (box && counts.get(box) < shortestMonth) box = composedParent(box);
      if (box) groups.set(box, [...groups.get(box) ?? [], day]);
    }
    return [...groups].map(([box, cells]) => ({
      days: cells.map((day) => ({
        index: pickerItem(state, day), day: dayNumber(day), disabled: pickerDisabled(day),
      })),
      dates: cells.map((day) => dayName(day, counts)),
      levels: calendarLevels(state, box, cells),
    }));
  }

  // Collects the attributes that can hold a day's full date.
  function dayName(day, counts) {
    const names = [];
    // An element around several days says nothing about one of them.
    for (let el = day; counts.get(el) === 1; el = composedParent(el)) {
      for (const { name, value } of el.attributes) {
        // Calendars keep the date in one of these attributes, and data attributes have many names.
        if (/^(?:aria-label|title|datetime|data-.+)$/.test(name)) names.push(value.slice(0, 80));
      }
    }
    return clean(names.join(' '));
  }

  // The month name and the arrows are in the calendar or in an element around it.
  function calendarLevels(state, box, days) {
    const levels = [];
    const inline = containsComposed(state.el, box);
    // More than five levels up is usually the whole page.
    for (let area = box; area && area !== documentRoot && levels.length < 5; area = composedParent(area)) {
      if (!inline && containsComposed(area, state.el)) break;
      levels.push(calendarLevel(state, area, days));
    }
    return levels;
  }

  function calendarLevel(state, area, days) {
    const level = { text: '', fields: [], controls: [] };
    let visited = 0;
    for (const { node } of walkTree(area)) {
      // Calendars are small. A larger element is a part of the page around an inline one.
      if (++visited > 20_000) break;
      if (node.nodeType === 3) {
        if (!days.includes(composedParent(node)) && readableText(node)) level.text += ` ${node.nodeValue}`;
      } else if (node instanceof HTMLElement && visible(node)) {
        addCalendarControl(state, node, { level, days });
      }
    }
    level.text = clean(level.text, 400); // A month name comes early in the text.
    return level;
  }

  function addCalendarControl(state, node, { level, days }) {
    if (node.matches('select, input[type=number]') && !sensitive(node)) {
      const shown = node.selectedOptions ? node.selectedOptions[0]?.label ?? '' : node.value;
      level.text += ` ${shown}`;
      const choices = Array.from(node.options ?? [], (option) => clean(option.label));
      level.fields.push({ index: pickerItem(state, node), value: clean(shown), options: choices });
    } else if (node.matches(pickerControls) && !days.some((day) => node.contains(day))) {
      level.controls.push({ index: pickerItem(state, node), name: `${label(node)} ${node.className}` });
    }
  }
