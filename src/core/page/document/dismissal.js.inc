
  const consentMarker = '[data-consent], [data-cookie-banner], [id*=cookie-banner i], [id*=consent i], [class*=cookie-banner i]';
  const dismissModal = 'dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]';
  const dismissControl = 'button, a[href], [role=button], input[type=button], input[type=submit], [role=switch], [role=checkbox], input[type=checkbox]';

  function isOverlay(el) {
    if (!visible(el) || el === documentRoot) return false;
    if (el.matches(`${dismissModal}, ${consentMarker}`)) return true;
    if (getComputedStyle(el).position !== 'fixed') return false;
    const { width, height } = el.getBoundingClientRect();
    // Exclude thin fixed bars and small floating controls that do not form an overlay.
    return width >= Math.min(220, innerWidth / 2) && height >= 48;
  }

  function normalizedPhrase(value) {
    // Trim UI punctuation and fold Unicode compatibility forms used in localized button captions.
    return value.normalize('NFKC').toLocaleLowerCase().replace(/[!！.。:：]+$/u, '').trim();
  }

  function overlayKind(el) {
    return el.matches(consentMarker) || mentions(el, operation.phrases.cookie) ? 'cookies' : 'overlay';
  }

  function mentions(el, words) {
    const text = normalizedPhrase(recordContent(el).text);
    return words.some((word) => text.includes(word));
  }

  function overlayWithin(el, target) {
    if (!target) return true;
    return containsComposed(el, target) || containsComposed(target, el);
  }

  function dismissCandidate(node, target) {
    if (node.nodeType !== 1 || !overlayWithin(node, target) || !isOverlay(node)) return;
    const kind = overlayKind(node);
    if (operation.dismissKind !== 'auto' && operation.dismissKind !== kind) return;
    const choice = operation.choice ?? (kind === 'cookies' ? 'decline' : 'close');
    const result = dismissTarget(node, { kind, choice, target });
    const ready = result.control && (target || dismissalInView(result.control));
    return { node, kind, choice, ready: Boolean(ready), ...result };
  }

  function dismissalInView({ target, type }) {
    if (type === 'escape') return true;
    // Prefer a control that can be hit now. The checked action still tries to reveal a fallback.
    return Boolean(hitPoint(target, { frameLocal: true, forAct: true }));
  }

  function preferredDismissal(found, candidate) {
    if (!candidate) return found;
    if (!found) return candidate;
    if (!candidate.control) return found;
    if (!found.control) return candidate;
    if (candidate.ready !== found.ready) return candidate.ready ? candidate : found;
    return candidate.kind === 'cookies' && found.kind !== 'cookies' ? candidate : found;
  }

  function dismissScan() {
    const target = operation.ref && globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el;
    if (operation.ref && !target?.isConnected) return { error: 'The dismissal reference is no longer on the page.' };
    let found;
    for (const node of readableNodes(documentRoot)) {
      found = preferredDismissal(found, dismissCandidate(node, target));
      if (found?.ready && found.kind === 'cookies') break;
    }
    return dismissalScanReceipt(found);
  }

  function dismissalScanReceipt(found) {
    if (!found) return { found: false };
    const { node, control, kind, choice, leftOn } = found;
    return { found: true, kind, choice, overlay: stableRef(node, operation.overlayRef), control: control && dismissRef(control), ...(leftOn?.length && { leftOn }) };
  }

  function dismissalGone() {
    const overlay = globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el;
    return { gone: !overlay || !isOverlay(overlay) };
  }

  function dismissTarget(overlay, { kind, choice, target }) {
    const actions = dismissalControls(overlay, operation.phrases);
    const preferred = target?.matches(dismissControl) ? actions.filter(({ node }) => node === target) : actions;
    if (kind === 'cookies' && choice === 'decline') return declineChoice(actions, preferred);
    const control = chooseDismissal(preferred, [choice === 'accept' ? 'accept' : 'close']);
    return { control: control ?? overlayEscape(overlay, { kind, choice }) };
  }

  function dismissalControls(overlay, phrases) {
    const controls = Array.from(readableNodes(overlay)).filter((node) => node.nodeType === 1 && node.matches(dismissControl));
    return controls.map((node) => dismissControlState(node, { overlay, phrases }));
  }

  function overlayEscape(overlay, { kind, choice }) {
    if (kind !== 'overlay' || choice !== 'close') return;
    const focused = deepActiveElement();
    if (focused && containsComposed(overlay, focused) && !actionError(actionTarget(focused))) {
      return { node: focused, type: 'escape', caption: 'Escape' };
    }
  }

  function dismissControlState(node, { overlay, phrases }) {
    const caption = label(node, labelPreviewChars, true);
    const normalized = normalizedPhrase(caption);
    const kind = Object.keys(phrases).find((name) =>
      !['cookie', 'cookieWord', 'requiredCategory'].includes(name) && phrases[name].includes(normalized));
    const type = kind === 'bareRefusal' ? bareRefusalType(overlay, phrases) : kind;
    const target = consentClickTarget(node, overlay);
    return {
      node, target, type, caption, checked: controlChecked(node), usable: Boolean(target), locked: disabled(node),
      necessary: phrases.requiredCategory.includes(normalized),
    };
  }

  // Elsewhere "Reject" may answer a timesheet or a data request, so it stays an unrecognised button.
  function bareRefusalType(overlay, { cookieWord }) {
    if (mentions(overlay, cookieWord)) return 'decline';
  }

  function consentClickTarget(node, overlay) {
    if (actionError(actionTarget(node))) return;
    if (visible(node)) return node;
    if (!node.matches('input[type=checkbox]')) return;
    return Array.from(node.labels).find((label) => containsComposed(overlay, label)
      && visible(label) && !actionError(actionTarget(label)));
  }

  function declineChoice(actions, preferred) {
    const direct = chooseDismissal(preferred, ['reject', 'decline', 'necessary']);
    if (direct) return { control: direct };
    const preferences = operation.preferences || actions.some(({ type }) => type === 'save');
    if (!preferences) return { control: chooseDismissal(preferred, ['manage']) };
    const checked = activePreferences(actions);
    const enabled = checked.filter(({ locked }) => !locked);
    const leftOn = checked.map(({ caption }) => caption);
    const inspected = checked.length || actions.some(({ checked, necessary }) => checked === false && !necessary);
    if (!enabled.length) return { control: inspected ? chooseDismissal(preferred, ['save']) : undefined, leftOn };
    const toggle = enabled.find((item) => item.checked === true && item.usable && preferred.includes(item));
    return { control: toggle && { ...toggle, type: 'optional' }, leftOn };
  }

  function chooseDismissal(actions, options) {
    for (const type of options) {
      const match = actions.find((item) => item.type === type && item.usable);
      if (match) return match;
    }
  }

  function activePreferences(actions) {
    return actions.filter(({ checked, necessary }) => (checked === true || checked === 'mixed') && !necessary);
  }

  function consentSaveState({ overlay, phrases }, button) {
    const panel = globalThis.__ainsepDocumentNodes?.get(overlay)?.el;
    const observed = 'Optional choices changed before saving. Inspect the consent preferences.';
    if (!panel?.isConnected || !containsComposed(panel, button)) return { dispatched: false, observed };
    const active = activePreferences(dismissalControls(panel, phrases));
    const leftOn = active.map(({ caption }) => caption);
    if (active.some(({ locked }) => !locked)) return { dispatched: false, observed, leftOn };
    return { leftOn };
  }

  function dismissRef({ node, target = node, type, caption }) {
    return { ref: stableRef(target, operation.matchRef), label: caption, type };
  }

  function deliverElement() {
    const { el, manual, error } = checkedReadEntry();
    if (error) return { error };
    if (manual) return { error: 'This element requires manual inspection.' };
    // The public side of a composed event loses any path segment within a closed root.
    for (let root = el.getRootNode(); root.host; root = root.host.getRootNode()) {
      if (root.mode === 'closed') return { error: 'The closed shadow root cannot hand off this exact element.' };
    }
    el.dispatchEvent(new Event(operation.eventName, { bubbles: true, composed: true }));
    return { delivered: true };
  }

  function publicRefState(el, info) {
    const bool = (value, fallback) => value === 'true' ? true : value === 'false' ? false : fallback;
    const selected = bool(el.getAttribute('aria-selected'), el instanceof HTMLOptionElement ? el.selected : undefined);
    const required = requiredField(el) || bool(el.getAttribute('aria-required'), el.required);
    const readOnly = bool(el.getAttribute('aria-readonly'), el.readOnly);
    const link = closestComposed(el, 'a[href], area[href]');
    const href = publicRefPath(link);
    return {
      href, selected, required, readOnly,
      checked: info.checked,
      expanded: bool(info.expanded),
      inputType: el instanceof HTMLInputElement ? el.type : undefined,
    };
  }

  function publicRefPath(link) {
    if (link && URL.canParse(linkHref(link), location.href)) {
      const target = new URL(linkHref(link), location.href);
      if (target.origin === location.origin && ['http:', 'https:'].includes(target.protocol)
        && !target.pathname.startsWith('//') && clean(target.pathname, 240) === target.pathname) return target.pathname;
    }
  }
