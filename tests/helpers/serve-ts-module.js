/**
 * Static-server helper for browser DOM tests that serve app_front modules raw
 * (unbundled) to Chromium. Browsers cannot run `.ts` or bare side-effect
 * `.scss`/`.css` module imports, so `.ts` is answered with type-stripped
 * JavaScript and `.scss`/`.css` with an empty JS module (after checking the
 * file exists). The production app only serves the webpack bundle, so this
 * exists purely for the ad-hoc test servers.
 */
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

/**
 * @param {string} filePath absolute path of the requested file
 * @returns {{ type: string, body: string | Buffer }}
 */
export function readServedModule(filePath) {
  if (filePath.endsWith('.ts')) {
    return { type: 'text/javascript', body: stripTypeScriptTypes(readFileSync(filePath, 'utf8')) };
  }
  if (/\.s?css$/.test(filePath)) {
    readFileSync(filePath);
    return { type: 'text/javascript', body: 'export {};\n' };
  }
  return {
    type: /\.m?js$/.test(filePath) ? 'text/javascript' : 'text/html',
    body: readFileSync(filePath),
  };
}
