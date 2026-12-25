const svgNamespace = 'http://www.w3.org/2000/svg';
const iconPath = '../core/panel/icons.svg';

export function setIcon(element, name) {
  element.querySelector('use')?.setAttribute('href', `${iconPath}#${name}`);
}

export function prependIcon(element, name) {
  const { ownerDocument } = element;
  const icon = ownerDocument.createElementNS(svgNamespace, 'svg');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('class', 'panel-icon');
  icon.append(ownerDocument.createElementNS(svgNamespace, 'use'));
  element.prepend(icon);
  setIcon(element, name);
}
