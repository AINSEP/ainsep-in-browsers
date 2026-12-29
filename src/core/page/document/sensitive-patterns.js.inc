
  const textPattern = /\b(?:\d[ -]?){13,19}\b|\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/gi;
  // The same values read across element edges, where boxes can join with no space and so leave no word boundary.
  const splitPattern = /(?:\d[ -]?){13,}|(?:sk-[a-z0-9_-]{12,}|Bearer ?[a-z0-9_.-]{12,})/gi;
  // The card words. A form that holds one of these pays when it is submitted. Card names need a token boundary and a
  // known ending, so that ordinary acc-* identifiers and an email form's cc-recipients are not cards.
  const cardPattern = /(?:card.number|(?:^|[^a-z0-9])cc-(?:num(?:ber)?|exp(?:iry|iration|-month|-year)?|csc|cvv|cvc|type|name|given-name|additional-name|family-name)(?![a-z])|cvv|cvc|credit.card)/i;
  const otherSecretPattern = /(?:password|passcode|one.time.code|verification.code|security.code|api.key|access.token|private.key|seed.phrase|routing.number|secret|(?:^|[\s_-])(?:otp|ssn)(?:$|[\s_-]))/i;
  const fieldPattern = new RegExp(`${cardPattern.source}|${otherSecretPattern.source}`, 'i');
  // The controller knows a payment, delete or permission target by this prefix (core/controller/approvals.js).
  const approvalMarker = 'approval-needed:';
  const pressableControls = 'a[href], area[href], button, input[type=button], input[type=submit], input[type=image], input[type=reset], [role~=button], [role~=link], [role~=menuitem]';
  // PIN also names ordinary actions such as pinning a tab. Treat it as a credential on value controls.
  const pinPattern = /(?:^|[\s_-])pin(?:$|[\s_-])/i;
  const privateText = 'script, style, noscript, input, textarea, select, [contenteditable]';
  // These hold or take a value, so a secret one is left to the person. Pressing anything else reveals nothing.
  const valueFields = 'input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], [role=searchbox], [role=spinbutton], [role=combobox]';
  // Their names say what they do, not what they hold: "API keys", "Reset password", "Show password".
  const namedInputs = 'input[type=button], input[type=submit], input[type=reset], input[type=image], input[type=checkbox], input[type=radio], input[type=file]';
  const namedControls = 'a[href], area[href], summary, button, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=switch], [role=checkbox], [role=radio]';
  // Six or more characters without a space that mix letters and digits can be a key or password shown on a button.
  const shownKey = /^(?=\S*\d)(?=\S*[a-z])\S{6,}$/i;
