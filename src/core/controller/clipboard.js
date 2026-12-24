import { textPage } from '../bounded-text.js';
import { record } from './sessions.js';

// Windows stores clipboard line breaks as CRLF, so a correct write can read back with different line endings.
const sameLines = (text) => text.replace(/\r\n?/g, '\n');

export async function useClipboard(context, owner, { input }) {
  const { clipboard } = context;
  if (input.action === 'read') {
    const text = await clipboard.read();
    record(context, 'Read the clipboard text.');
    return { ...textPage(text, input), totalChars: text.length, untrustedPageContent: true };
  }
  await clipboard.write(input.text);
  record(context, 'Replaced the clipboard text.');
  const verified = sameLines(await clipboard.read()) === sameLines(input.text);
  return { written: true, verified, totalChars: input.text.length };
}
