// Runs in the page. Browsers show a leave prompt only in a document that a person or native input has used.
export function userWasActive() {
  return navigator.userActivation.hasBeenActive;
}
