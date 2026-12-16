import { t } from '../../app_front/i18n/index.js';
import { render } from 'lit';
import { renderVisualComparison } from '../../app_front/features/devices/androidLabResults.js';
window.renderAndroidComparison = report => render(renderVisualComparison({ api: { artifactUrl: (run, device, name) => `/artifacts/${run}/${device}/${name}` } }, report), document.querySelector('main'));

window.androidFailedLabel = t('androidLab.status.failed');
