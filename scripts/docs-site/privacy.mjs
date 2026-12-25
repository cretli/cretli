import os from "node:os";
import { findPrivateMatches } from "../lib/doc-screenshot-privacy.mjs";
/** @type {Array<[string, RegExp]>} */
const checks = [
  ['local path', /(?:[\\/](?:home|users|mnt|volume\d+)[\\/]|[a-z]:\\|\\\\[\w.-]+\\)/i],
  ['internal address', /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.|\b[\w-]+\.(?:local|lan|internal)\b/i],
  ['identity', /[\w.+-]+@[\w.-]+\.[a-z]{2,}|:\/\/[^/\s"<>]+@/i],
  ['credential', /-----BEGIN [\w ]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|sk-|AKIA|xox[baprs]-)[\w-]{12,}|\bbearer\s+[\w.~-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i],
  ['assignment', /(?:password|passwd|secret|token|login|username|api[_-]?key|cookie|authorization)["']?\s*[:=]\s*["']?[^\s<>"']+/i],
  ['commercial context', /\b(?:sklep\w*|shop|shopify|storefront|e-commerce|woocommerce)\b/iu],
];

export function privacyIssues(name, source) {
  const decoded = source.normalize('NFKC').replace(/&(?:quot|apos|#39);/gi, '"')
    .replace(/%([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const issues = findPrivateMatches(decoded, { privateTokens: process.env.CRETLI_PRIVATE_TOKENS, hostname: os.hostname(), username: os.userInfo().username === "root" ? "" : os.userInfo().username });
  return issues.map(reason => name + ": " + reason).concat(checks.filter(([, pattern]) => pattern.test(decoded)).map(([reason]) => name + ': ' + reason));
}
