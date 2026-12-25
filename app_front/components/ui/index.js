// Barrel: side-effect import of all shared UI components (cr-*).
// The pre-auth entry imports primitives individually to avoid application services.

import './cr-badge.js';
import './cr-alert.js';
import './cr-bar-button.js';
import './cr-bar-input.js';
import './cr-bar-textarea.js';
import './cr-bar-select.js';
import './cr-searchable-select.js';
import './cr-icon-button.js';
import './cr-checkbox.js';
import './cr-switch.js';
import './cr-radio.js';
import './cr-collapsible.js';
import { installDisclosureStyles } from './cr-disclosure.js';
import './cr-dialog.js';
import './cr-form-field.js';
import './cr-sheet.js';
import './cr-dropdown-menu.js';
import './cr-tabs.js';
import './cr-fs-picker.js';
import './cr-emoji-picker.js';
import './cr-swipe-picker.js';
import './cr-segmented-control.js';
import './cr-meter.js';
import './cr-skeleton.js';
import './cr-countdown-bar.js';

import './cr-scope-badge.js';

if (typeof document !== 'undefined' && document.head) installDisclosureStyles(document);
