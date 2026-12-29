
  function fileTransfer(Transfer = DataTransfer) {
    const data = new Transfer();
    const staged = globalThis[Symbol.for('ainsep-file-pieces')];
    for (const [index, file] of operation.files.entries()) {
      // A large file was staged on this document beforehand, in pieces that are each valid base64.
      const pieces = file.data === undefined ? staged[index] : [file.data];
      const parts = pieces.map((piece) => Uint8Array.from(atob(piece), (character) => character.charCodeAt(0)));
      data.items.add(new File(parts, file.name, { type: file.mimeType }));
    }
    delete globalThis[Symbol.for('ainsep-file-pieces')];
    return data;
  }

  // Firefox shows synthetic drag data only to the principal that added it. A transfer that this isolated script builds
  // looks empty to the page, so build it with the page's own constructor. Chrome has no such view and needs none.
  function pageDataTransfer() {
    return /** @type {any} */ (window).wrappedJSObject?.DataTransfer ?? DataTransfer;
  }

  // Follows the browser's drag order: a page accepts a drag by cancelling dragover, and only then gets a drop.
  async function dropFiles({ x, y }) {
    const point = { clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true, dataTransfer: fileTransfer(pageDataTransfer()) };
    const accepts = (target, type, relatedTarget = null) => !target.dispatchEvent(new DragEvent(type, { ...point, relatedTarget }));
    let target = openHit(document, x, y);
    accepts(target, 'dragenter');
    accepts(target, 'dragover');
    // Many pages answer dragenter by rendering an overlay that takes the drop. Give it time to appear.
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    const over = openHit(document, x, y);
    if (over && over !== target) {
      accepts(over, 'dragenter', target);
      accepts(target, 'dragleave', over);
      target = over;
    }
    if (!accepts(target, 'dragover')) {
      accepts(target, 'dragleave');
      return { dispatched: true, accepted: false,
        observed: 'Synthetic drag events were dispatched, but nothing accepted them, so no files were dropped. Choose another element or upload to a file input.' };
    }
    const accepted = accepts(target, 'drop');
    return { dispatched: true, accepted,
      observed: accepted ? 'The page accepted the drop. Inspect the page to see what it did with the files.'
        : 'The page allowed the drag but did not handle the drop. Inspect the page before retrying.' };
  }

  function uploadFiles(el) {
    const data = fileTransfer();
    el.files = data.files;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      dispatched: true,
      observed: el.files?.length === data.files.length ? 'The file input reflects the selected attachments.' : 'The page changed the file input after attachment.',
    };
  }

  function chooserUpload() {
    const el = chooserTarget();
    // The chooser belongs to another document, or to an input that the page never inserted.
    if (!el) return { unclaimed: true };
    // The adapter inserted this input only so that this operation could reach it.
    if (operation.detached) el.remove();
    const error = validateUpload(el);
    if (error) return { error };
    return uploadFiles(el);
  }

  function chooserTarget() {
    for (const { node } of walkTree(documentRoot, true)) {
      if (node.nodeType !== 1 || node.getAttribute(chooserAttribute) !== operation.chooserToken) continue;
      node.removeAttribute(chooserAttribute);
      return node;
    }
  }
