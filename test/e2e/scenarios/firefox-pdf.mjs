import { join } from 'node:path';

export function firefoxPdfPath(scratch) {
  return join(scratch, 'downloads', 'fixture-print.pdf');
}

// Substitute only the OS file picker in this disposable profile. Firefox still creates the PDF through tabs.saveAsPDF.
const chooseFixturePdf = `
  const { classes: Cc, interfaces: Ci, manager } = Components;
  const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(arguments[0]);
  const factory = {
    createInstance(iid) {
      return {
        init() {},
        appendFilter() {},
        get file() { return file; },
        open(callback) { callback.done(Ci.nsIFilePicker.returnOK); },
        QueryInterface: ChromeUtils.generateQI(["nsIFilePicker"]),
      }.QueryInterface(iid);
    },
    QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
  };
  manager.QueryInterface(Ci.nsIComponentRegistrar).registerFactory(
    Services.uuid.generateUUID(), "AINSEP fixture PDF picker", "@mozilla.org/filepicker;1", factory
  );
`;

export async function installPdfPicker(url, { scratch, signal }) {
  async function command(endpoint, body) {
    const response = await fetch(url + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const { value } = await response.json();
      throw new Error(`Firefox PDF fixture setup failed: ${value.message}`);
    }
  }

  await command('/moz/context', { context: 'chrome' });
  try {
    await command('/execute/sync', { script: chooseFixturePdf, args: [firefoxPdfPath(scratch)] });
  } finally {
    await command('/moz/context', { context: 'content' });
  }
}
