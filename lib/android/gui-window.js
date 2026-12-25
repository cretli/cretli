/**
 * Proof from `dumpsys window` that the screen being read is the bound app's own
 * window. Anything unexpected (launcher, keyboard, permission dialog, popup,
 * overlay, unreadable output) is `unsupported-window`.
 */

import { guiError } from '../gui-use/errors.js';

const FOCUSED = /^Window\{([0-9a-f]+) u(\d+) ([^\s{}]+)\}$/;
const HEADER = /^(\s*)Window #\d+ Window\{([0-9a-f]+) u\d+ [^}]*\}:\s*$/;
/** Window types an app activity or its own dialog can have. */
const APP_TYPES = new Set(['BASE_APPLICATION', 'APPLICATION', 'APPLICATION_STARTING', 'DRAWN_APPLICATION', '1', '2', '3', '4']);
/** Window types drawn over other apps without taking the focus. */
const OVERLAY_TYPES = new Set(['APPLICATION_OVERLAY', 'SYSTEM_ALERT', 'SYSTEM_OVERLAY', 'PHONE', 'PRIORITY_PHONE', 'SYSTEM_ERROR', '2002', '2003', '2006', '2007', '2010', '2038']);
const HIDDEN = /\b(?:mHasSurface=false|isOnScreen=false|isVisible=false|mViewVisibility=0x[48])\b/;

const IME_TYPES = new Set(['INPUT_METHOD', '2011']);
const FRAME = /\b(?:mFrame|frame)=\[(-?\d+),(-?\d+)\]/;
const CONTENT_INSETS = /\bmGivenContentInsets=\[-?\d+,(-?\d+)\]/;

/**
 * Top edge of the shown keyboard in screen pixels, `null` when none is shown.
 * A keyboard whose position cannot be read counts as covering everything.
 */
function keyboardTop(blocks) {
  const tops = blocks.filter((block) => !block.hidden && IME_TYPES.has(block.type)).map((block) => {
    const frame = FRAME.exec(block.text), insets = CONTENT_INSETS.exec(block.text);
    return frame && insets ? Number(frame[2]) + Number(insets[1]) : 0;
  });
  return tops.length ? Math.min(...tops) : null;
}

const refuse = (detail) => guiError('unsupported-window', { detail });

function windowBlocks(output) {
  const blocks = [];
  let block = null;
  for (const line of output.split(/\r?\n/)) {
    const header = HEADER.exec(line);
    if (header) {
      block = { hash: header[2], indent: header[1].length, body: [] };
      blocks.push(block);
    } else if (block && line.trim()) {
      if (line.length - line.trimStart().length > block.indent) block.body.push(line);
      else block = null;
    }
  }
  return blocks.map(({ hash, body }) => {
    const text = body.join('\n');
    return { hash, text, package: /\bpackage=(\S+)/.exec(text)?.[1] || '', type: /\bty=(\w+)/.exec(text)?.[1] || '', hidden: HIDDEN.test(text) };
  });
}

/**
 * @param {string} output full `dumpsys window`
 * @param {string} pkg the bound application id
 * @returns {{ id: string, imeTop: number | null }} identity of the focused app window and the keyboard edge
 */
export function inspectWindows(output, pkg) {
  const source = String(output || '');
  const focused = [...new Set([...source.matchAll(/\bmCurrentFocus=(.*)$/gm)].map((m) => m[1].trim()).filter((v) => v && v !== 'null'))];
  if (focused.length !== 1) throw refuse('no single focused window');
  const match = FOCUSED.exec(focused[0]);
  if (!match) throw refuse('the focused window cannot be identified');
  const [, hash, user, token] = match;
  // An activity window is titled `package/Activity`; popups, the keyboard and overlays are not.
  if (!token.startsWith(`${pkg}/`)) throw refuse('the focused window does not belong to the bound app');
  const blocks = windowBlocks(source);
  const own = blocks.find((block) => block.hash === hash);
  if (!own || own.package !== pkg || !APP_TYPES.has(own.type)) throw refuse('the focused window has no confirmed origin');
  const covering = blocks.some((block) => !block.hidden && block.package !== pkg && (!block.type || OVERLAY_TYPES.has(block.type)));
  if (covering) throw refuse('another window is drawn over the app');
  return { id: `${hash}:u${user}:${token}`.slice(0, 256), imeTop: keyboardTop(blocks) };
}
