const offscreenPage = 'platform/offscreen/downloads.html';

export function createOffscreenDocument(api) {
  let creatingDocument;

  return async function ensureDocument() {
    if (!api.offscreen) throw new Error('Chrome needs offscreen access to prepare local files.');
    if (!creatingDocument) {
      creatingDocument = (async () => {
        const contexts = await api.runtime.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT'],
          documentUrls: [api.runtime.getURL(offscreenPage)],
        });
        if (!contexts.length) {
          await api.offscreen.createDocument({
            url: offscreenPage,
            reasons: ['BLOBS', 'CLIPBOARD'],
            justification: 'Encode masked clips, prepare temporary local file URLs and use the clipboard.',
          });
        }
      })().finally(() => {
        creatingDocument = undefined;
      });
    }
    await creatingDocument;
  };
}
