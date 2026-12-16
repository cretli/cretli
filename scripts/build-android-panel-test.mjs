/** Compile the Android panel for isolated UI tests without touching production bundles or data/. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpack from 'webpack';
import config from '../app_front/webpack.dev.js';

const output = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-android-front-'));
const testConfig = /** @type {import('webpack').Configuration} */ ({
  ...config, mode: 'development', watch: false, cache: false,
  entry: { android: ['./features/devices/androidPanel.js', './features/devices/androidDeviceSettings.js'] },
  output: { ...config.output, path: output, publicPath: '/bundle/' },
  // This entry contains no icons; avoid generating assets in the working tree.
  plugins: config.plugins.filter((plugin) => plugin.constructor.name !== 'BuildMdiSubsetPlugin'),
});
const compiler = webpack(testConfig);
compiler.run((error, stats) => {
  const failed = error || stats.hasErrors();
  if (failed) console.error(error || stats.toString({ all: false, errors: true }));
  else { console.error(stats.toString({ all: false, warnings: true, timings: true })); console.log(output); }
  compiler.close(() => { process.exitCode = failed ? 1 : 0; });
});
