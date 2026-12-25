/** Worker entry of temp-files-job.js: one scan per thread. */
import { parentPort, workerData } from 'node:worker_threads';
import { scanTempFiles } from './temp-scan.js';

parentPort?.postMessage(scanTempFiles({ remove: workerData?.remove === true, ...(workerData?.dir ? { dir: workerData.dir } : {}) }));
