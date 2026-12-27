import { cardFallback } from './panel-focus.js';
import { addressPrefix } from '../urls.js';

function readArguments(item, { name, prompt, url, steps }) {
  const editing = item?.id ? { action: 'edit', shortcutId: item.id } : { action: 'save' };
  if (!item || item.kind === 'prompt') return { ...editing, name, prompt };
  if (item.kind === 'recipe') return { ...editing, name, recipe: { url, steps: JSON.parse(steps) } };
  return { ...editing, name };
}

function fillShortcutFields($, item) {
  $('shortcut-name').value = item?.name ?? '';
  $('shortcut-prompt').value = item?.prompt ?? '';
  $('shortcut-prompt-field').hidden = Boolean(item && item.kind !== 'prompt');
  const recipe = item?.kind === 'recipe';
  $('shortcut-recipe-fields').hidden = !recipe;
  $('shortcut-url').disabled = !recipe;
  $('shortcut-steps').disabled = !recipe;
  if (recipe) {
    $('shortcut-url').value = addressPrefix(item.origin) + item.path;
    // Indentation keeps the recorded steps readable in the editor.
    $('shortcut-steps').value = JSON.stringify(item.steps, null, 2);
  }
}

export function bindShortcutEditor({ $, readForm, send, notice, inline }) {
  const form = $('shortcut-editor');
  let editor;
  function edit(next, trigger) {
    if (inline.collapse(next?.id)) {
      editor = undefined;
      return;
    }
    editor = { item: next };
    fillShortcutFields($, next);
    inline.open(next?.id, trigger);
    $('shortcut-name').focus();
  }

  $('new-shortcut').onclick = () => edit(undefined, $('new-shortcut'));
  $('cancel-shortcut').onclick = () => {
    editor = undefined;
    inline.close();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = form.querySelector('button[type=submit]');
    if (submit.disabled) return;
    if (form.ownerDocument.activeElement === submit) $('shortcut-name').focus();
    submit.disabled = true;
    const current = editor;
    try {
      const args = readArguments(current.item, readForm(form));
      await send('call', { name: 'browser_shortcuts', args });
      // A cancelled save can settle after another editor has opened.
      if (current === editor) inline.close();
      notice();
    } catch (error) {
      notice(error instanceof SyntaxError ? 'invalidWorkflowSteps' : error);
    } finally {
      submit.disabled = false;
    }
  };
  return edit;
}

// Keep the same form while a poll replaces the surrounding workflow cards.
export function bindInlineEditor(form, fallback) {
  const home = form.parentElement;
  let current;
  function mount(trigger) {
    current.trigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    const card = trigger.closest('.workflow');
    if (card) card.append(form);
    else trigger.after(form);
  }
  function close(removed = false) {
    if (!current) return;
    const { trigger } = current;
    const focused = form.contains(form.ownerDocument.activeElement);
    current = undefined;
    trigger.setAttribute('aria-expanded', 'false');
    form.hidden = true;
    home.append(form);
    if (!focused) return;
    if (removed) fallback.focus();
    else if (trigger.isConnected && !trigger.disabled) trigger.focus();
    else cardFallback(trigger.closest('.workflow'), fallback).focus();
  }
  return {
    open(id, trigger) {
      current?.trigger.setAttribute('aria-expanded', 'false');
      current = { id, trigger };
      mount(trigger);
      form.hidden = false;
    },
    collapse(id) {
      if (!current || current.id !== id) return false;
      close();
      return true;
    },
    refresh(findTrigger) {
      if (!current?.id) return;
      const trigger = findTrigger(current.id);
      if (trigger) mount(trigger);
      else close(true);
      return trigger;
    },
    close,
  };
}
