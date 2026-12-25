const pageCheckCharacterLimit = 80_000; // The page check scans at most this many characters.
export function checkMessage(matched) {
  return matched ? { key: 'phraseFound' } : { key: 'phraseNotFound', values: { limit: pageCheckCharacterLimit } };
}
