/**
 * Body of a "decision answer" user turn: what the human decided, with a verdict badge and the
 * subject of the decision instead of the raw transcript line.
 */
import { parseDecisionAnswer } from '../../../../../lib/decision-answer-view.js';
import { t } from '../../../../i18n/index.js';

const PLAY_TONES = Object.freeze({ running: 'info', done: 'ok', failed: 'err', denied: 'err', expired: 'muted' });

/**
 * @param {string} className
 * @param {string} [text]
 * @returns {HTMLSpanElement}
 */
function span(className, text = '') {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

/**
 * @param {ReturnType<typeof parseDecisionAnswer>} answer
 * @returns {{ tone: string, icon: string, title: string, badge: string, details: string[], note: string }}
 */
function presentDecisionAnswer(answer) {
  if (answer.kind === 'choice') {
    return { tone: 'info', icon: 'check-circle-outline', title: answer.text, badge: '', details: [], note: '' };
  }
  if (answer.kind === 'play') {
    const tone = PLAY_TONES[answer.state] || 'muted';
    return {
      tone,
      icon: tone === 'ok' ? 'check-circle-outline' : tone === 'err' ? 'close-circle-outline' : 'clock-outline',
      title: `Google Play · ${t(`sdkView.decisionAnswer.playAction.${answer.action}`)}`,
      badge: t(`sdkView.decisionAnswer.playState.${answer.state}`),
      details: answer.error ? [answer.error] : [],
      note: '',
    };
  }
  const upload = answer.kind === 'upload';
  return {
    tone: answer.approved ? 'ok' : 'err',
    icon: answer.approved ? 'check-circle-outline' : 'close-circle-outline',
    title: t(upload ? 'sdkView.decisionAnswer.upload' : 'sdkView.decisionAnswer.domain'),
    badge: t(answer.approved ? 'sdkView.decisionAnswer.approved' : 'sdkView.decisionAnswer.denied'),
    details: upload ? [answer.files, `→ ${answer.domain}`] : [answer.domain],
    note: !upload && answer.interact ? t('sdkView.decisionAnswer.interact') : '',
  };
}

/**
 * @param {string} text transcript text of the turn
 * @returns {HTMLDivElement}
 */
export function createDecisionAnswerBody(text) {
  const view = presentDecisionAnswer(parseDecisionAnswer(text));
  const root = document.createElement('div');
  root.className = `sdk-rich-decision sdk-rich-decision--${view.tone}`;
  const head = document.createElement('div');
  head.className = 'sdk-rich-decision__head';
  const icon = span(`sdk-rich-decision__icon mdi mdi-${view.icon}`);
  icon.setAttribute('aria-hidden', 'true');
  head.append(icon, span('sdk-rich-decision__title', view.title));
  if (view.badge) head.append(span('sdk-rich-decision__badge', view.badge));
  root.append(head);
  if (view.details.length) {
    const details = document.createElement('div');
    details.className = 'sdk-rich-decision__details';
    details.append(...view.details.map((line) => span('sdk-rich-decision__line', line)));
    root.append(details);
  }
  if (view.note) root.append(span('sdk-rich-decision__note', view.note));
  return root;
}
