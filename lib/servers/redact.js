import { isIP } from 'node:net';

/** Redact network and credential shaped data before it reaches an agent. */
const TOKEN_PATTERNS = [
  /\b(?:Bearer\s+)?(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/gi,
  /\b[A-Za-z0-9_-]{32,}\b/g,
];

export function redactServerText(value) {
  return String(value ?? '')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => ip.split('.').slice(0, 3).join('.') + '.0/24')
    .replace(/(?<![A-Fa-f0-9:.])(?:[A-Fa-f0-9]{0,4}:){2,}[A-Fa-f0-9]{0,4}(?![A-Fa-f0-9:.])/g, (candidate) => {
      if (isIP(candidate) !== 6) return candidate;
      const [left, right = ''] = candidate.split('::');
      const before = left ? left.split(':') : [];
      const after = right ? right.split(':') : [];
      const groups = [...before, ...Array(8 - before.length - after.length).fill('0'), ...after];
      return `${groups.slice(0, 3).map((group) => group || '0').join(':')}::/48`;
    })
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<redacted-email>')
    .replace(TOKEN_PATTERNS[0], '<redacted-token>')
    .replace(TOKEN_PATTERNS[1], '<redacted-token>');
}

export function boundServerText(value, maxBytes = 64 * 1024) {
  const text = String(value ?? '');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, ''), truncated: true };
}
