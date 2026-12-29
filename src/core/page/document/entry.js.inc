// Chrome serializes this function and executes it in the extension's isolated world.
export function operateOnDocument(operation) {
  // A blank frame has the origin "null" until its page writes it with document.open, which gives it the page's address.
  // Its document ID already identifies it, so the origin adds nothing there.
  if (operation.origin !== 'null' && location.origin !== operation.origin && !operation.origins?.includes(location.origin)) {
    return { error: 'The page changed to a different site.' };
  }
