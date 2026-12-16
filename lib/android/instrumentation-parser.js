/**
 * Parser of `am instrument -w -r` raw output into a JUnit-style JSON report.
 *
 * Status codes of `INSTRUMENTATION_STATUS_CODE` (AndroidJUnitRunner):
 *    1 = test started, 0 = passed, -1 = error, -2 = failure,
 *   -3 = ignored, -4 = assumption failure.
 * A test that started but never reported a final code means the test process
 * died (crash); `INSTRUMENTATION_RESULT: shortMsg=Process crashed.` and
 * `INSTRUMENTATION_FAILED` mark the same at the run level.
 */

const FINAL_STATUS = new Map([
  [0, 'passed'],
  [-1, 'error'],
  [-2, 'failed'],
  [-3, 'ignored'],
  [-4, 'assumption-failure'],
]);
const MAX_STACK = 16 * 1024;
const MAX_TESTS = 20000;

/**
 * Splits the output into `{ kind, key, value }` records. A value continues on
 * following lines until the next `INSTRUMENTATION_` line (stack traces).
 * @param {string} output
 */
function records(output) {
  const out = [];
  let current = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    const status = /^INSTRUMENTATION_(STATUS|RESULT): ([^=]+)=(.*)$/.exec(line);
    const code = /^INSTRUMENTATION_(STATUS_CODE|CODE): (-?\d+)\s*$/.exec(line);
    const failed = /^INSTRUMENTATION_FAILED: ?(.*)$/.exec(line);
    if (status) { current = { kind: status[1], key: status[2].trim(), value: status[3] }; out.push(current); continue; }
    if (code) { current = null; out.push({ kind: code[1], value: Number(code[2]) }); continue; }
    if (failed) { current = null; out.push({ kind: 'FAILED', value: failed[1] }); continue; }
    if (/^INSTRUMENTATION_/.test(line) || /^OK \(\d+ tests?\)/.test(line) || /^FAILURES!!!/.test(line)) { current = null; continue; }
    if (current && current.value.length < MAX_STACK) current.value += '\n' + line;
  }
  return out;
}

/**
 * @param {string} output raw `am instrument -r` text
 * @returns {{
 *   status: 'passed'|'failed'|'crash'|'no-tests',
 *   processCrashed: boolean,
 *   summary: { tests: number, passed: number, failures: number, errors: number, skipped: number, assumptionFailures: number, crashed: number },
 *   testcases: Array<{ classname: string, name: string, status: string, stack?: string }>,
 *   result: { code: number|null, shortMsg: string, longMsg: string, failed: string },
 * }}
 */
export function parseInstrumentationOutput(output) {
  /** @type {Array<{ classname: string, name: string, status: string, stack?: string }>} */
  const testcases = [];
  let bundle = {};
  let running = null;
  const result = { code: null, shortMsg: '', longMsg: '', failed: '' };
  for (const rec of records(output)) {
    if (rec.kind === 'STATUS') { bundle[rec.key] = rec.value; continue; }
    if (rec.kind === 'RESULT') {
      if (rec.key === 'shortMsg') result.shortMsg = rec.value.trim().slice(0, 500);
      if (rec.key === 'longMsg') result.longMsg = rec.value.trim().slice(0, 2000);
      continue;
    }
    if (rec.kind === 'FAILED') { result.failed = rec.value.trim().slice(0, 500); continue; }
    if (rec.kind === 'CODE') { result.code = rec.value; continue; }
    // STATUS_CODE closes one status bundle.
    const classname = String(bundle.class || '').trim(), name = String(bundle.test || '').trim();
    const code = rec.value;
    if (code === 1) {
      running = { classname, name };
    } else if (FINAL_STATUS.has(code) && classname && testcases.length < MAX_TESTS) {
      const testcase = { classname, name, status: /** @type {string} */ (FINAL_STATUS.get(code)) };
      if (code < 0 && bundle.stack) testcase.stack = String(bundle.stack).slice(0, MAX_STACK);
      testcases.push(testcase);
      if (running && running.classname === classname && running.name === name) running = null;
    }
    bundle = {};
  }
  const processCrashed = Boolean(running) || /process crashed/i.test(result.shortMsg) || Boolean(result.failed);
  if (running && testcases.length < MAX_TESTS) testcases.push({ classname: running.classname, name: running.name, status: 'crash', stack: result.longMsg || result.shortMsg || undefined });
  const count = (status) => testcases.filter((t) => t.status === status).length;
  const summary = {
    tests: testcases.length,
    passed: count('passed'),
    failures: count('failed'),
    errors: count('error'),
    skipped: count('ignored'),
    assumptionFailures: count('assumption-failure'),
    crashed: count('crash'),
  };
  // A clean run reports INSTRUMENTATION_CODE: -1 (Activity.RESULT_OK).
  const status = processCrashed ? 'crash'
    : summary.failures || summary.errors ? 'failed'
      : !summary.tests ? 'no-tests'
        : result.code !== null && result.code !== -1 ? 'failed' : 'passed';
  return { status, processCrashed, summary, testcases, result };
}
