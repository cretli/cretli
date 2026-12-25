/**
 * Agent markers on the real screen (scripts/linux/desktop_overlay.py): a green frame, the agent's pointer,
 * click rings and a badge with Stop. Only decoration: every failure leaves the session working without them.
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { linuxDesktopEnv } from './linux-env.js';
import { resolveCommunicationLanguage } from '../communication-language.js';

/** The pointer glides to its target this long, and the action waits for it. */
export const OVERLAY_TRAVEL_MS = 350;

const TEXTS = Object.freeze({
  en: Object.freeze({
    control: 'Cretli agent is in control', view: 'Cretli agent is watching', paused: 'Cretli agent is paused', stop: 'Stop',
    click: 'Click', double: 'Double click', right: 'Right click', move: 'Move', drag: 'Drag', scroll: 'Scroll', type: 'Typing', key: 'Key press',
  }),
  pl: Object.freeze({
    control: 'Agent Cretli steruje', view: 'Agent Cretli patrzy', paused: 'Agent Cretli wstrzymany', stop: 'Zatrzymaj',
    click: 'Klik', double: 'Dwuklik', right: 'Prawy klik', move: 'Ruch', drag: 'Przeciąganie', scroll: 'Przewijanie', type: 'Wpisywanie', key: 'Klawisz',
  }),
});

/**
 * Overlay command of an agent action. Typed text and keys are never part of it.
 * @param {Record<string, any>} action resolved action, positions as fractions of the shared picture
 * @param {Record<string, string>} texts
 */
export function overlayCommand(action, texts) {
  const kind = action.op !== 'click' ? action.op : action.double ? 'double' : action.button === 'right' ? 'right' : 'click';
  const label = [texts[kind], action.name].filter(Boolean).join(': ');
  if (!Number.isFinite(action.x)) return { t: 'note', label };
  return {
    t: 'act', x: action.x, y: action.y, label, ms: OVERLAY_TRAVEL_MS, press: action.op === 'click',
    ...(action.op === 'drag' ? { x2: action.x2, y2: action.y2 } : {}),
    ...(action.box ? { box: action.box } : {}),
  };
}

/**
 * @param {{ area: number[], view?: boolean, onStop: () => void, log?: any, spawnImpl?: typeof spawn, language?: string }} options
 */
export function launchDesktopOverlay({ area, view = false, onStop, log = console, spawnImpl = spawn, language = resolveCommunicationLanguage() }) {
  const texts = TEXTS[/** @type {keyof typeof TEXTS} */ (language)] || TEXTS.en;
  const title = view ? texts.view : texts.control;
  const script = fileURLToPath(new URL('../../scripts/linux/desktop_overlay.py', import.meta.url));
  const child = spawnImpl('python3', ['-I', script], { env: linuxDesktopEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  let ready = false;
  let ended = false;
  let output = '';
  let errors = '';
  const end = () => { ready = false; ended = true; };
  const write = (value) => { if (!ended && child.stdin.writable) child.stdin.write(`${JSON.stringify(value)}\n`); };
  child.stdin.on('error', end);
  child.on('error', (error) => { end(); log.warn?.(`[desktop] agent overlay unavailable: ${error.message}`); });
  child.on('exit', (code) => {
    if (!ended && code) log.warn?.(`[desktop] agent overlay ended (${code}): ${errors.trim().split('\n').at(-1) || ''}`);
    end();
  });
  child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-2000); });
  child.stdout.on('data', (chunk) => {
    output += chunk;
    const lines = output.split('\n');
    output = (lines.pop() || '').slice(-2000);
    for (const line of lines) {
      let event = null;
      try { event = JSON.parse(line); } catch { continue; }
      if (ended) return;
      if (event.ev === 'ready') ready = true;
      else if (event.ev === 'stop') onStop();
      else if (event.ev === 'failed') log.warn?.(`[desktop] agent overlay hidden: ${event.error}`);
    }
  });
  write({ area, title, stop: texts.stop });
  return {
    /** Shows the action. @returns {number} how long the action should wait for the pointer (ms) */
    act(action) {
      if (!ready) return 0;
      const command = overlayCommand(action, texts);
      write(command);
      return command.t === 'act' ? OVERLAY_TRAVEL_MS : 0;
    },
    paused(value) { write({ t: 'state', paused: value, title: value ? texts.paused : title }); },
    close() {
      if (ended) return;
      end();
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      timer.unref?.();
      child.once('exit', () => clearTimeout(timer));
    },
  };
}
