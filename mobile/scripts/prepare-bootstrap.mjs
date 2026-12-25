import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { en } from '../../app_front/i18n/en.js';
import { pl } from '../../app_front/i18n/pl.js';

const root = new URL('../', import.meta.url);
const generated = new URL('bootstrap/generated/', root);
await mkdir(generated, { recursive: true });
await writeFile(new URL('strings.js', generated), `export const strings = ${JSON.stringify({ en: en.mobile, pl: pl.mobile })};\n`);
// The bootstrap shares the actual design tokens, without bundling app_front.
const tokens = await readFile(new URL('../../app_front/css/tokens.scss', import.meta.url), 'utf8');
await writeFile(new URL('tokens.css', generated), tokens.replace(/^\s*\/\/.*$/gm, ''));
for (const [lang, dict] of Object.entries({ en: en.mobile, pl: pl.mobile })) {
  const directory = new URL(`android/app/src/main/res/values${lang === 'en' ? '' : '-pl'}/`, root);
  await mkdir(directory, { recursive: true });
  const escape = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll("'", "\\'");
  await writeFile(new URL('mobile_strings.xml', directory), `<?xml version="1.0" encoding="utf-8"?>\n<!-- Generated from app_front/i18n by prepare-bootstrap.mjs. -->\n<resources>\n${Object.entries(dict).filter(([key]) => key === 'configure' || key.startsWith('notificationChannel') || key === 'notificationQuietChannel' || key.startsWith('share') || key.startsWith('pairNative') || key === 'micDenied' || key === 'fileDenied').map(([key, value]) => `    <string name="mobile_${key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}">${escape(value)}</string>`).join('\n')}\n</resources>\n`);
}
console.log(`Mobile bootstrap prepared: ${fileURLToPath(generated)}`);
