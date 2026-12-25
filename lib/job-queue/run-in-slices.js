const SLICE_MS = 10;

/**
 * Run a generator to its end, giving the event loop a turn whenever a slice has used up its time.
 *
 * @template T
 * @param {Generator<void, T, void>} steps
 * @returns {Promise<T>}
 */
export async function runInSlices(steps) {
  let sliceStart = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - sliceStart < SLICE_MS) continue;
    await new Promise((resolve) => setImmediate(resolve));
    sliceStart = performance.now();
  }
}
