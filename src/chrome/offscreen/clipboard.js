// Chrome never focuses the offscreen page, so navigator.clipboard rejects here. The copy and paste editing commands
// work without focus because the extension has the clipboard permissions.
/** @param {Pick<Document, 'createElement' | 'execCommand' | 'body'>} document */
export function createClipboard(document) {
  function run(command, { value = '', exchange }) {
    const field = document.createElement('textarea');
    // Chrome skips the copy command when nothing is selected.
    field.value = value;
    document.body.append(field);
    let text;
    field.addEventListener(command, (event) => {
      event.preventDefault();
      text = exchange(/** @type {ClipboardEvent} */ (event).clipboardData);
    });
    try {
      field.select();
      document.execCommand(command);
    } finally {
      field.remove();
    }
    if (text === undefined) throw new Error('Chrome did not allow access to the clipboard.');
    return text;
  }

  return {
    read: () => run('paste', { exchange: (data) => data.getData('text/plain') }),
    write: (value) =>
      run('copy', {
        // Select a placeholder for empty writes, then provide the actual clipboard data in the copy event.
        value: value || ' ',
        // The field would change the line endings, so hand Chrome the original text.
        exchange(data) {
          data.setData('text/plain', value);
          return value;
        },
      }),
  };
}
