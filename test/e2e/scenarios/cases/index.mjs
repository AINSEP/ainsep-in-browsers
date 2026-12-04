import { browserSwitch } from './browser-switch.mjs';
import { loginHandoff } from './login-handoff.mjs';
import { recordClip } from './record-clip.mjs';
import { shortcuts } from './shortcuts.mjs';
import { captureGeometry } from './capture-geometry.mjs';
import { crossSiteNavigation } from './cross-site-navigation.mjs';
import { openAndClick } from './open-and-click.mjs';
import { pageActions } from './page-actions.mjs';

export const scenarios = [
  openAndClick,
  crossSiteNavigation,
  pageActions,
  captureGeometry,
  recordClip,
  loginHandoff,
  browserSwitch,
  shortcuts,
];
