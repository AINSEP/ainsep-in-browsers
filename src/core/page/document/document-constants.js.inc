  const embeddedFrame = 'iframe, frame';
  const pointerControls = [
    'a, area, button, input, textarea, select, option, summary, label, video[controls], audio[controls]',
    '[contenteditable]:not([contenteditable=false]), [role=button], [role=link], [role=checkbox], [role=radio]',
    '[role=menuitem], [role=menuitemcheckbox], [role=switch], [role=listbox], [role=option], [role=tab], [role=textbox]',
  ].join(', ');
  const documentRoot = document.body ?? document.documentElement;
  // The debugger tags the input that a page control's file chooser belongs to.
  const chooserAttribute = 'data-ainsep-file-chooser';
