/** Seed data and mutations shared by the web fixture; mirrors FixtureState.java. */

export const RECORD_COUNT = 45;
export const recordId = (index) => `REC-${String(index).padStart(3, '0')}`;

export function seedState(trialId) {
  return {
    schemaVersion: 1,
    trialId,
    selectedId: null,
    mutationCount: 0,
    records: Array.from({ length: RECORD_COUNT }, (_, i) => ({ id: recordId(i + 1), text: `Record ${String(i + 1).padStart(3, '0')}` })),
  };
}
