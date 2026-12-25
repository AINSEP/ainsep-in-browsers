import { artifactSink, imageFileExtension, storeGenerated } from './generated-files.js';

export function captureSettings({ format, quality, scale, output }) {
  const retain = output === 'artifact' || output === 'file';
  return { format, quality, scale, retain, compare: true };
}

export async function retainScreenshot(context, owner, { image, scope, input }) {
  const { retained, mimeType } = image;
  if (!retained) return undefined;
  const { tabId } = scope;
  const { bytes } = retained;
  const filename = input.saveAs ?? `screenshot-${context.now()}.${imageFileExtension(mimeType)}`;
  const chunks = [bytes];
  const screenshot = { masks: retained.masks ?? [] };
  if (input.output !== 'file') return storeGenerated(context, owner, { filename, mimeType, tabId, chunks, screenshot });
  const artifact = artifactSink(context, owner, { tabId, source: 'generated', screenshot });
  return context.files.saveGenerated(
    { ...scope, artifact },
    { chunks, bytes: bytes.byteLength },
    { filename, mimeType },
  );
}

export function screenshotRepresentation(image, file, outlined) {
  const { retained, scale = 'fit', pixelRatio, mimeType, width, height } = image;
  const shown = retained ?? outlined ?? image;
  const inline = outlined ?? { width, height };
  const preview = inline.width !== shown.width || inline.height !== shown.height;
  return {
    width: shown.width,
    height: shown.height,
    format: mimeType.split('/')[1],
    scale,
    ...(pixelRatio !== undefined && { pixelRatio }),
    ...(preview && { preview: { width: inline.width, height: inline.height, scaled: true } }),
    ...(file && { file, fileId: file.fileId }),
  };
}
