import { captureGeometry } from './capture-geometry.mjs';
import { crossSiteNavigation } from './cross-site-navigation.mjs';
import { openAndClick } from './open-and-click.mjs';
import { pageActions } from './page-actions.mjs';

export const scenarios = [openAndClick, crossSiteNavigation, pageActions, captureGeometry];
