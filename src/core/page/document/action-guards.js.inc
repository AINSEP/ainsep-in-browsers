
  function actionCaption(label) {
    // Zero-width characters could otherwise split a phrase that still reads as one.
    return label.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  }

  function pays(label) {
    // Match complete phrases, so text about an unrelated action still runs normally.
    return /\b(pay now|buy now|place order|send money|(?:confirm|make|submit) (?:a )?payment|(?:confirm|complete) (?:purchase|checkout))\b/i.test(actionCaption(label));
  }

  function grantsAccess(label) {
    // A single word such as "authorize" can refer to an ordinary sign-in action.
    return /\b(grant access|authorize app)\b/i.test(actionCaption(label));
  }

  function captionDisplayed(el) {
    if (!el.isConnected || getComputedStyle(el).visibility !== 'visible') return false;
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      const style = getComputedStyle(ancestor);
      if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    }
    return true;
  }

  function captionPart(node) {
    const hasArea = (rect) => rect.width > 0 && rect.height > 0;
    if (node.localName === 'input' && ['submit', 'button', 'reset'].includes(node.type)) {
      if (captionDisplayed(node) && [...node.getClientRects()].some(hasArea)) return node.value;
    }
    if (node.nodeType !== 3) return '';
    const parent = composedParent(node);
    if (!parent || closestComposed(parent, privateText) || !captionDisplayed(parent)) return '';
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].some(hasArea) ? node.nodeValue : '';
  }

  // A delete control's caption starts with the word, at most after a lead such as "Yes," or "Permanently". Text that
  // only mentions deleting, and names such as delete.js, do not count.
  function saysDelete(label) {
    return /^\W*(?:(?:yes|ok|okay|confirm|permanently|bulk)\W+)*(?:delete(?![-./_]?\w)|empty (?:the )?(?:recycle )?(?:trash|bin)\b)/i
      .test(label.replace(/[\u200B-\u200D\u2060\uFEFF]/g, ''));
  }

  // Hovering, scrolling and keys other than Enter and Space leave a delete control unpressed.
  function pressesTarget() {
    return !operation.passive && (!operation.key || ['Enter', 'Space'].includes(operation.key));
  }

  // Only a button or link deletes. The control around the target decides, so a press on its icon counts too.
  function deletes(el) {
    const control = pressesTarget() && closestComposed(el, pressableControls);
    return Boolean(control) && (saysDelete(label(control)) || captionSays(control, saysDelete));
  }

  function captionSays(el, says) {
    const parts = [];
    let length = 0;
    let visited = 0;
    for (const { node } of walkTree(el, true)) {
      // A short caption identifies the control without scanning an entire large subtree.
      if (++visited > 500 || length >= 240) break;
      // Collapse whitespace first so indentation or padding cannot use up the text budget.
      const part = captionPart(node).replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').slice(0, 240);
      if (!part.trim()) continue;
      parts.push(part);
      length += part.length + 1;
    }
    // Text runs can split either words or their separators.
    return says(clean(parts.join(' '), 240)) || says(clean(parts.join(''), 240));
  }

  function actionTarget(el, info = description(el)) {
    // Submitting a form that holds a card field pays, whatever the button says.
    const paysCard = submitControl(el) && holdsCard(el.form ?? el.closest('form'));
    const payment = paysCard || pays(info.label) || captionSays(el, pays);
    const ordinaryAction = !payment && (grantsAccess(info.label) || captionSays(el, grantsAccess) || deletes(el));
    return {
      ...info,
      sensitive: info.sensitive && el.matches(valueFields),
      manualAction: payment || ordinaryAction,
      ordinaryAction,
    };
  }

  // The controller repeats the operation with its exact target key in `approved`.
  function approvalError({ manualAction, label, destination, ordinaryAction = false }) {
    if (!manualAction) return;
    // Only the ordinary action key can use the MCP client's approval. Payment keys still repeat as before.
    const key = JSON.stringify(ordinaryAction ? [label, destination, true] : [label, destination]);
    if (!operation.approved?.includes(key)) return approvalMarker + key;
  }

  function actionError(info, allowSensitive = false) {
    if (info.disabled) return 'The element is disabled.';
    if (info.sensitive && !allowSensitive) return 'Complete this sensitive action manually.';
    return approvalError(info);
  }

  function insideSensitive(el) {
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      if (sensitive(ancestor)) return true;
    }
    return false;
  }
