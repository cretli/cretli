/**
 * Reads the transcript text of a human decision answer (`origin.subtype === 'decision'`) back into
 * its parts, so the chat can draw a localized card. Parsing the stored text also covers turns that
 * are already in history. Unknown texts (decision card choices, free answers) return `choice`.
 */

const UPLOAD = /^(✅|⛔) the upload of ([\s\S]+) to (\S+)$/u;
const DOMAIN = /^(✅|⛔) the domain (\S+?)( with forms and uploads)?$/u;
const PLAY = /^Google Play: (prepare|submit|publish_draft|promote|reconcile|trust_folder|listing) — (running|done|failed|denied|expired)(?: \(([a-z0-9-]+)\))?$/u;
const PLAY_PROMPT_ACTION = /^Action: (prepare|submit|publish_draft|promote|reconcile|trust_folder|listing)$/mu;
const PLAY_PROMPT_STATE = /^State: (done|failed|denied|expired)(?: \(([a-z0-9-]+)\))?$/mu;
const FREE_TEXT_CHOSEN = 'Free-text answer (none of the listed options)';

/**
 * Extracts the human choice from a full `[DECISION ANSWER]` agent prompt persisted by older
 * mailbox deliveries before `displayText` was preserved on queued rows.
 *
 * @param {string} value
 * @returns {string | null}
 */
function parseLegacyDecisionPrompt(value) {
  if (!value.startsWith('[DECISION ANSWER]\n')) return null;
  const body = value.replace(/\nContinue the work according to this answer\.$/u, '');
  const chosenMatch = /^Chosen: (.+)$/mu.exec(body);
  if (!chosenMatch) return null;
  const chosenRaw = chosenMatch[1].trim();
  const answerIdx = body.indexOf('\nAnswer: ');
  const free = answerIdx >= 0 ? body.slice(answerIdx + '\nAnswer: '.length).trim() : '';
  if (chosenRaw === FREE_TEXT_CHOSEN) return free || chosenRaw;
  const label = chosenRaw.split(' — ')[0].trim() || chosenRaw;
  return free ? `${label}\n${free}` : label;
}

/**
 * @param {unknown} text
 * @returns {{ kind: 'upload', approved: boolean, files: string, domain: string }
 *   | { kind: 'domain', approved: boolean, domain: string, interact: boolean }
 *   | { kind: 'play', action: string, state: string, error: string }
 *   | { kind: 'choice', text: string }}
 */
export function parseDecisionAnswer(text) {
  const value = String(text || '').trim();
  const upload = UPLOAD.exec(value);
  if (upload) return { kind: 'upload', approved: upload[1] === '✅', files: upload[2], domain: upload[3] };
  const domain = DOMAIN.exec(value);
  if (domain) return { kind: 'domain', approved: domain[1] === '✅', domain: domain[2], interact: Boolean(domain[3]) };
  const play = PLAY.exec(value);
  if (play) return { kind: 'play', action: play[1], state: play[2], error: play[3] || '' };
  if (value.startsWith('[PLAY RESULT]\n')) {
    const action = PLAY_PROMPT_ACTION.exec(value);
    const state = PLAY_PROMPT_STATE.exec(value);
    if (action && state) return { kind: 'play', action: action[1], state: state[1], error: state[2] || '' };
  }
  const legacyChoice = parseLegacyDecisionPrompt(value);
  if (legacyChoice) return { kind: 'choice', text: legacyChoice };
  return { kind: 'choice', text: value };
}
