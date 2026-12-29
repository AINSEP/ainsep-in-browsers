
  function authState() {
    // Match common dedicated auth URL segments without mistaking links to them for a visible challenge.
    const authPath = /(?:^|\/)(?:login|log-in|signin|sign-in|captcha|challenge|verify)(?:\/|$)/i;
    const challengeSelector = [
      'input[type=password]', 'input[autocomplete=one-time-code]',
      'iframe[src*=captcha i]', 'iframe[title*=captcha i]', '[class*=captcha i]',
    ].join(', ');
    const challenge = authPath.test(location.pathname) || Array.from(document.querySelectorAll(challengeSelector)).some(visible);
    // A visible sign-out control is positive evidence when the original login was missed during a redirect.
    const signOut = /^(?:log|sign)\s*out$/i;
    const signedIn = Array.from(document.querySelectorAll('a, button, [role=button]')).some(
      (control) => visible(control) && signOut.test(clean(control.getAttribute('aria-label') || control.textContent)),
    );
    return { challenge, signedIn };
  }
