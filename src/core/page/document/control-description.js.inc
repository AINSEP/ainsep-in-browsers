
  function role(el) {
    return el.getAttribute('role')?.trim().split(/\s+/)[0] || ({
      A: 'link', BUTTON: 'button', SELECT: el.multiple || el.size > 1 ? 'listbox' : 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button',
      INPUT: ({ button: 'button', submit: 'button', checkbox: 'checkbox', radio: 'radio', reset: 'button', file: 'file input' })[el.type] ?? 'textbox',
    })[String(el.tagName).toUpperCase()] || (el.isContentEditable ? 'textbox' : 'control');
  }

  // Keep labels short in repeated snapshot and action receipts.
  const labelPreviewChars = 160;

  function label(el, limit = labelPreviewChars, read = false) {
    return clean(labelTextParts(el, { limit, read }) || role(el), limit);
  }

  function labelTextParts(el, { limit, read }) {
    // Keep the existing scan size for short labels and read more when comparing a longer name.
    const maxChars = Math.max(labelScanChars, limit);
    const names = (refs, allowHidden) => Array.from(refs, (reference) =>
      labelDetails(reference, { allowHidden, maxChars, read }).text).filter(Boolean).join(' ');
    return names(labelReferences(el), true)
      || el.getAttribute('aria-label')
      || names(el.labels ?? [], false)
      || fallbackLabel(el)
      || labelContent(el, { read, maxChars })
      || el.getAttribute('name');
  }

  function fallbackLabel(el) {
    return el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder');
  }

  function syntheticTargetDescription(el) {
    const manual = sensitive(el);
    // Keep a bounded, already-masked tool receipt and never copy editable control contents.
    const limit = 80;
    return { tag: el.localName, label: manual ? 'Sensitive field' : clean(labelTextParts(el, { limit, read: true }), limit) };
  }

  function labelContent(el, options) {
    return (el.isContentEditable || el instanceof HTMLSelectElement ? '' : labelDetails(el, options).text)
      // A same-origin frame has its own element classes, so instanceof would miss the caption of its buttons.
      || (el.localName === 'input' && ['submit', 'button', 'reset'].includes(el.type) ? el.value : '');
  }

  function options(el) {
    return Array.from(el.options).filter((option) => !option.disabled && !option.closest('optgroup[disabled]'));
  }

  function checkboxState(el) {
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      return el.indeterminate ? 'mixed' : el.checked;
    }
    if (!['checkbox', 'switch', 'menuitemcheckbox'].includes(role(el))) return undefined;
    const checked = el.getAttribute('aria-checked');
    if (checked === 'true') return true;
    if (checked === 'false') return false;
    return checked === 'mixed' ? 'mixed' : undefined;
  }

  function disabled(el) {
    return el.matches(':disabled') || Boolean(closestComposed(el, '[aria-disabled="true"]'));
  }

  function requiredField(el) {
    return el.required === true || el.getAttribute('aria-required') === 'true';
  }

  function submitControl(el) {
    return el.matches('button, input') && ['submit', 'image'].includes(el.type);
  }

  function cardField(el) {
    if (!el.matches('input:not([type=submit], [type=button], [type=reset]), select, textarea')) return false;
    const names = ['autocomplete', 'name', 'id', 'aria-label', 'placeholder'].map((name) => el.getAttribute(name));
    const labels = [...labelReferences(el), ...ownLabels(el)]
      .map((label) => labelDetails(label, { allowHidden: true, closed: true }).text);
    return cardPattern.test([...names, ...labels].join(' '));
  }

  function holdsCard(form) {
    return [...(form?.elements ?? [])].some(cardField);
  }

  function linkHref(el) {
    // SVG anchors expose an animated string rather than an HTML URL.
    const href = el?.href;
    return typeof href === 'string' ? href : href?.baseVal;
  }

  function svgLink(el) {
    return !(el instanceof HTMLElement) && el.localName === 'a' && Boolean(linkHref(el));
  }

  function matchesControl(el, selector) {
    // SVG links are not HTML elements, and the older xlink:href form never matches a[href].
    return el instanceof HTMLElement ? el.matches(selector) : svgLink(el);
  }

  function description(el) {
    const target = closestComposed(el, 'a, area');
    const form = el.form ?? el.closest('form');
    const submits = el.matches('button, input') && ['submit', 'image'].includes(el.type);
    const destination = linkHref(target) || (submits ? submitDestination(el, form) : '') || '';
    return {
      role: role(el),
      label: label(el),
      disabled: disabled(el),
      sensitive: sensitive(el),
      destination,
      checked: controlChecked(el),
      expanded: el.getAttribute('aria-expanded'),
      multiple: Boolean(el.multiple),
      choices: selectChoices(el),
    };
  }

  function submitDestination(el, form) {
    return el.getAttribute('formaction') ? el.formAction : form?.action;
  }

  function controlChecked(el) {
    return checkboxState(el) ?? (el instanceof HTMLInputElement && el.type === 'radio' ? el.checked : undefined);
  }

  function selectOptions(el, label) {
    const choices = options(el);
    const exact = choices.filter((option) => clean(option.label, Infinity) === label);
    // Snapshots abbreviate long labels. Keep accepting a unique abbreviated option label.
    return exact.length ? exact : choices.filter((option) => clean(option.label) === label);
  }

  function optionsByValue(el, value) {
    return options(el).filter((option) => option.value === value);
  }

  // The form tools document labels or values first, so each caller passes its own lookup order.
  function namedOptions(el, name, lookups) {
    for (const lookup of lookups) {
      const matches = lookup(el, name);
      if (matches.length) return matches;
    }
    return [];
  }

  function choiceError(el, name, count) {
    if (count) return 'matches more than one option. Use its value.';
    const known = Array.from(el.options).some((option) => option.value === name || clean(option.label, Infinity) === name);
    return known ? 'is disabled.' : 'is not an option.';
  }

  // Errors name a choice by its position so they never repeat page text.
  function chooseOptions(el, names, lookups) {
    if (!(el instanceof HTMLSelectElement)) return { error: 'Choose a dropdown or list.' };
    const chosen = new Set();
    for (const [index, name] of names.entries()) {
      const matches = namedOptions(el, name, lookups);
      if (matches.length !== 1) return { error: `Choice ${index + 1} ${choiceError(el, name, matches.length)}` };
      chosen.add(matches[0]);
    }
    if (!el.multiple && chosen.size !== 1) return { error: 'This dropdown takes exactly one option.' };
    return { chosen };
  }

  function applyChoices(el, chosen) {
    if (!el.multiple) {
      const [choice] = chosen;
      el.selectedIndex = choice.index;
      return () => el.options[el.selectedIndex] === choice;
    }
    for (const option of el.options) option.selected = chosen.has(option);
    return () => el.selectedOptions.length === chosen.size && Array.from(el.selectedOptions).every((option) => chosen.has(option));
  }

  function selectChoices(el) {
    return el instanceof HTMLSelectElement ? options(el).map((option) => [clean(option.label), option.value]) : undefined;
  }
