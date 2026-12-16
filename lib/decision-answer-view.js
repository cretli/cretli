/**
 * Reads the transcript text of a human decision answer (`origin.subtype === 'decision'`) back into
 * its parts, so the chat can draw a localized card. Parsing the stored text also covers turns that
 * are already in history. Unknown texts (decision card choices, free answers) return `choice`.
 */

const UPLOAD = /^(✅|⛔) the upload of ([\s\S]+) to (\S+)$/u;
const DOMAIN = /^(✅|⛔) the domain (\S+?)( with forms and uploads)?$/u;
const PLAY = /^Google Play: (prepare|submit|publish_draft|reconcile) — (done|failed|denied|expired)(?: \(([a-z0-9-]+)\))?$/u;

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
  return { kind: 'choice', text: value };
}
