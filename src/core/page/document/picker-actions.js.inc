
  function pickerPause(ms) {
    return new Promise((resolve) => { setTimeout(() => resolve(undefined), ms); });
  }

  // A short interval notices a popup soon after it is drawn without keeping the page busy.
  const pickerPollMs = 50;

  // Reads the open popup. With a patience it first waits for a view that differs from the last one.
  async function readPicker(state) {
    const end = performance.now() + operation.patience;
    let view = pickerView(state);
    if (operation.anywhere && canReadOpenPicker(state, view)) {
      // Plain list items stay out, because any page has many of them.
      state.known = new Set([...state.known].filter((item) => item.matches(`li:not(${pickerOptions})`)));
      view = pickerView(state);
    }
    while (JSON.stringify(view) === state.last && performance.now() < end) {
      await pickerPause(pickerPollMs);
      view = pickerView(state);
    }
    state.last = JSON.stringify(view);
    return view;
  }

  function canReadOpenPicker({ el }, { options, calendars }) {
    return !options.length && !calendars.length && pickerRoots(el).length === 1;
  }

  function pressPicked(state) {
    const item = state.items[operation.index];
    if (!item.isConnected || !visible(item)) return { error: 'The list or calendar changed while it was open. Take a fresh snapshot.' };
    const error = actionError(actionTarget(item));
    if (error) return { error };
    state.pressed = item;
    pressItem(item);
    return { pressed: true };
  }

  // Widgets listen to different parts of a press, so send all of them in the browser's order.
  function pressItem(el) {
    const { left, top, width, height } = el.getBoundingClientRect();
    const mouse = { bubbles: true, cancelable: true, composed: true, detail: 1, clientX: left + width / 2, clientY: top + height / 2 };
    const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
    if (el.dispatchEvent(new MouseEvent('mousedown', { ...mouse, buttons: 1 }))) el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', pointer));
    el.dispatchEvent(new MouseEvent('mouseup', mouse));
    activateElement(el);
  }

  function pickerKey(el, key) {
    for (const type of ['keydown', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true, composed: true }));
    }
  }

  function pressPickerKey({ el }) {
    el.focus({ preventScroll: true });
    pickerKey(el, operation.key);
    return { pressed: true };
  }

  // Types into the control itself, or into the search field that its popup focused.
  function typePicked(state) {
    const { el, focus } = state;
    const active = deepActiveElement();
    const candidates = [el, ...el.querySelectorAll('input'), ...(active && active !== focus ? [active] : [])];
    const field = candidates.find((item) => writable(item) && visible(item) && !sensitive(item));
    if (!field) return { typed: false };
    state.typed ??= { field, text: field.isContentEditable ? field.textContent : field.value };
    field.focus({ preventScroll: true });
    setPickerText(field, operation.text);
    return { typed: true };
  }

  function setPickerText(field, text) {
    if (field.isContentEditable) {
      selectEditor(field, false);
      insertByCommand({ text }); // The command sends its own input event.
    } else {
      setNativeValue(field, text);
      field.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    }
    // Older widgets filter on keyup, and date fields read their text on change.
    pickerKey(field, 'Unidentified');
    if (operation.date) field.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Moves a long list by most of its height, because some lists keep only their visible options.
  function scrollPicked({ items }) {
    const area = findScrollableArea(items[operation.index], false);
    if (!area) return { moved: false };
    const before = area.scrollTop;
    if (operation.restart) area.scrollTop = 0;
    else area.scrollTop += area.clientHeight * 0.8; // Keep some options in view so none are skipped.
    // A background tab sends no scroll events, and the list draws its next options on one.
    if (document.hidden) area.dispatchEvent(new Event('scroll'));
    return { moved: area.scrollTop !== before };
  }

  // Sets the year or month field of a calendar.
  function setPicked({ items }) {
    const field = items[operation.index];
    if (field instanceof HTMLSelectElement) {
      field.selectedIndex = Array.from(field.options).findIndex((option) => clean(option.label) === operation.text);
    } else setFillText(field, operation.text);
    for (const type of ['input', 'change']) field.dispatchEvent(new Event(type, { bubbles: true }));
    pickerKey(field, 'Unidentified');
    return { set: true };
  }

  // Steps one part of a segmented date field with the arrow keys until it holds the value.
  async function stepPicked({ items }) {
    const el = items[operation.index];
    const reading = () => Number(el.getAttribute('aria-valuenow') || NaN);
    el.focus({ preventScroll: true });
    let distance = Infinity;
    while (reading() !== operation.value) {
      const before = el.getAttribute('aria-valuenow');
      if (!el.isConnected || !hasFocus(el)) return { set: false };
      pickerKey(el, reading() > operation.value ? 'ArrowDown' : 'ArrowUp');
      await undefined; // Most fields answer before the next task, which a background tab delays.
      // The field answers within a frame or two. Ten short waits are enough for a slow one.
      for (let wait = 0; wait < 10 && el.getAttribute('aria-valuenow') === before; wait++) await pickerPause(pickerPollMs / 5);
      const left = Math.abs(reading() - operation.value);
      if (!(left < distance)) return { set: false };
      distance = left;
    }
    return { set: true };
  }

  // Reports what the control shows after the choice.
  async function checkPicked(state) {
    const { el, pressed } = state;
    const chosen = () => pressed?.isConnected && Boolean(pressed.closest(pickerChosen));
    const end = performance.now() + operation.patience;
    while (performance.now() < end && fieldText(el) === state.text && !chosen()) await pickerPause(pickerPollMs);
    const open = pickerOpen(state);
    // Some widgets show the choice next to a search field, which itself becomes empty.
    const around = el.parentElement?.parentElement ?? el;
    // The text of a control that holds the whole list or calendar names every choice.
    const text = pressed && containsComposed(el, pressed) ? '' : fieldText(el);
    return { text, chosen: Boolean(chosen()), open, around: open ? '' : clean(labelText(around)) };
  }

  function pickerOpen(state) {
    const { options: choices, calendars } = pickerView(state);
    return choices.length + calendars.length > 0;
  }

  function endPicker(state) {
    delete globalThis.__ainsepPicker;
    if (!operation.cancel) return { ended: true };
    if (state.typed) setPickerText(state.typed.field, state.typed.text);
    // Escape could close a dialog around the control if its own popup is closed already.
    if (pickerOpen(state)) pickerKey(state.el, 'Escape');
    return { ended: true };
  }

  const pickerSteps = {
    read: readPicker, press: pressPicked, key: pressPickerKey, type: typePicked, scroll: scrollPicked,
    set: setPicked, step: stepPicked, check: checkPicked, end: endPicker,
  };

  function pick() {
    const state = globalThis.__ainsepPicker;
    return state ? pickerSteps[operation.step](state) : { error: 'The dropdown or calendar is no longer open.' };
  }

  function selectionReceipt(el, matches) {
    if (!el.isConnected) {
      return { dispatched: true, verified: false, observed: 'The page replaced this control. Take a fresh snapshot.' };
    }
    return {
      dispatched: true, verified: matches, selected: Array.from(el.options).filter((option) => option.selected).map((option) => clean(option.label)),
      observed: matches ? 'The requested options are selected.' : 'Selection changed after input.',
    };
  }
