/**
 * Host oracle and reset for the com.cretli.guifixture debug app. Test-only: it is
 * not a product API and not an MCP tool, and the operator agent never sees it.
 *
 * The caller must run it in the process that owns the device leases of the
 * isolated test instance, after the trial timer stopped (read) or before it
 * starts (reset). Every call checks the access policy, the caller's own lease,
 * its allocation and the instance generation, runs in the shared device slot and
 * publishes nothing when access was lost meanwhile.
 */

export const FIXTURE_PACKAGE = 'com.cretli.guifixture';
export const RESET_ACTION = `${FIXTURE_PACKAGE}.RESET`;
const SERIAL_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TRIAL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_STATE_BYTES = 256 * 1024;

const oracleError = (code) => Object.assign(new Error(code), { code });

/** Validates the state schema shared with the web fixture. */
export function parseState(text) {
  let state;
  try { state = JSON.parse(text); } catch { throw oracleError('oracle-state-invalid'); }
  const ok = state && state.schemaVersion === 1
    && typeof state.trialId === 'string'
    && (state.selectedId === null || typeof state.selectedId === 'string')
    && Number.isInteger(state.mutationCount) && state.mutationCount >= 0
    && Array.isArray(state.records)
    && state.records.every((record) => typeof record?.id === 'string' && typeof record?.text === 'string');
  if (!ok) throw oracleError('oracle-state-invalid');
  return state;
}

/**
 * @param {{
 *   serial: string, owner: string, allocationId: string, generation?: number | null, workspace: string,
 *   policy: { check: (serial: string, options: object) => Promise<unknown> },
 *   leases: { list: () => Array<Record<string, any>>, withDeviceSlot: <T>(serial: string, fn: () => Promise<T>) => Promise<T> },
 *   runAdb: (args: string[]) => Promise<{ stdout: string }>,
 * }} options `runAdb` receives the full argv after `adb`.
 */
export function createFixtureOracle({ serial, owner, allocationId, generation = null, workspace, policy, leases, runAdb }) {
  if (!SERIAL_RE.test(String(serial))) throw oracleError('oracle-invalid-serial');
  if (!owner || !allocationId || !workspace) throw oracleError('lease-required');

  async function assertAccess() {
    await policy.check(serial, { workspace, allowPackages: [FIXTURE_PACKAGE] });
    const lease = leases.list().find((entry) => entry.serial === serial);
    if (!lease || lease.owner !== owner || lease.allocationId !== allocationId) throw oracleError('lease-required');
    if ((lease.generation ?? null) !== generation) throw oracleError('stale-generation');
  }

  const inSlot = (args) => leases.withDeviceSlot(serial, async () => {
    await assertAccess();
    const result = await runAdb(['-s', serial, ...args]);
    await assertAccess();
    return String(result.stdout);
  });

  return {
    async reset(trialId) {
      if (!TRIAL_RE.test(String(trialId))) throw oracleError('oracle-invalid-trial');
      const output = await inSlot(['shell', 'am', 'broadcast', '--include-stopped-packages', '-a', RESET_ACTION,
        '-n', `${FIXTURE_PACKAGE}/.ResetReceiver`, '--es', 'trialId', trialId]);
      if (!/Broadcast completed: result=1\b/.test(output)) throw oracleError('oracle-reset-failed');
    },

    /** @param {string} trialId the state must belong to this trial */
    async read(trialId) {
      const output = await inSlot(['exec-out', 'run-as', FIXTURE_PACKAGE, 'cat', 'files/gui-state.json']);
      if (output.length > MAX_STATE_BYTES) throw oracleError('oracle-state-invalid');
      const state = parseState(output);
      if (state.trialId !== trialId) throw oracleError('oracle-trial-mismatch');
      return state;
    },
  };
}
