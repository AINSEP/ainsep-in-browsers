function readArguments(item, { name, prompt, url, steps }) {
  const editing = item?.id ? { action: 'edit', shortcutId: item.id } : { action: 'save' };
  if (!item || item.kind === 'prompt') return { ...editing, name, prompt };
  if (item.kind === 'recipe') return { ...editing, name, recipe: { url, steps: JSON.parse(steps) } };
  return { ...editing, name };
}

export function bindShortcutEditor({ $, readForm, send, notice }) {
  const form = $('shortcut-editor');
  let editor;
  function edit(next) {
    editor = { item: next };
    $('shortcut-name').value = next?.name ?? '';
    $('shortcut-prompt').value = next?.prompt ?? '';
    $('shortcut-prompt-field').hidden = Boolean(next && next.kind !== 'prompt');
    $('shortcut-recipe-fields').hidden = next?.kind !== 'recipe';
    $('shortcut-url').disabled = $('shortcut-recipe-fields').hidden;
    $('shortcut-steps').disabled = $('shortcut-recipe-fields').hidden;
    if (next?.kind === 'recipe') {
      $('shortcut-url').value = next.origin + next.path;
      // Indentation keeps the recorded steps readable in the editor.
      $('shortcut-steps').value = JSON.stringify(next.steps, null, 2);
    }
    form.hidden = false;
    $('shortcut-name').focus();
  }

  $('new-shortcut').onclick = () => edit();
  $('cancel-shortcut').onclick = () => {
    form.hidden = true;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = form.querySelector('button[type=submit]');
    if (submit.disabled) return;
    submit.disabled = true;
    const current = editor;
    try {
      const args = readArguments(current.item, readForm(form));
      await send('call', { name: 'browser_shortcuts', args });
      // A cancelled save can settle after another editor has opened.
      if (current === editor) form.hidden = true;
      notice();
    } catch (error) {
      notice(error instanceof SyntaxError ? 'invalidWorkflowSteps' : error);
    } finally {
      submit.disabled = false;
    }
  };
  return edit;
}
