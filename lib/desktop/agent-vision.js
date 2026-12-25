import { execFile } from 'node:child_process';
import { failure } from './service.js';

/** The one control an element ID or a name part stands for. */
export function targetNode(tree, target) {
  const name = target.element?.trim().toLowerCase();
  const matches = tree.nodes.filter((node, i) => target.element_id !== undefined
    ? i + 1 === target.element_id : name && node.name.toLowerCase().includes(name));
  if (matches.length !== 1) throw failure(matches.length ? 'element-ambiguous' : 'element-not-found', 409);
  return matches[0];
}

export function targetRegion(tree, target) {
  const [x, y, w, h] = targetNode(tree, target).rect;
  return validateRegion([x / tree.width, y / tree.height, w / tree.width, h / tree.height]);
}

export function validateRegion(region) {
  if (!Array.isArray(region) || region.length !== 4 || !region.every(Number.isFinite)) throw failure('invalid-input');
  const [x, y, w, h] = region;
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w <= x || y + h <= y || x + w > 1 || y + h > 1) throw failure('invalid-input');
  return region;
}

/** Record the actual rounded source rectangle so all pointer operations invert the same transform. */
export async function cropFrame(jpeg, region, maxSize) {
  const [x, y, w, h] = validateRegion(region);
  const { default: sharp } = await import('sharp');
  const image = sharp(jpeg, { limitInputPixels: 2560 ** 2 });
  const { width, height } = await image.metadata();
  const left = Math.floor(x * width), top = Math.floor(y * height);
  const right = Math.min(width, Math.ceil((x + w) * width)), bottom = Math.min(height, Math.ceil((y + h) * height));
  const rect = { left, top, width: right - left, height: bottom - top };
  const data = await image.extract(rect).resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90 }).toBuffer();
  return { jpeg: data, region: [left / width, top / height, rect.width / width, rect.height / height] };
}

/** Compare decoded RGB channels. Keep a little context around the changed pixels. */
export async function changedFrame(previous, jpeg, maxSize) {
  if (previous.equals(jpeg)) return { unchanged: true };
  const { default: sharp } = await import('sharp');
  const decode = bytes => sharp(bytes, { limitInputPixels: 2560 ** 2 }).toColourspace('srgb')
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const [a, b] = await Promise.all([decode(previous), decode(jpeg)]);
  const { width, height } = b.info;
  if (a.info.width !== width || a.info.height !== height) return { jpeg };
  let left = width, top = height, right = 0, bottom = 0;
  for (let i = 0; i < b.data.length; i += 3) {
    if (Math.abs(a.data[i] - b.data[i]) < 12 && Math.abs(a.data[i+1] - b.data[i+1]) < 12 &&
        Math.abs(a.data[i+2] - b.data[i+2]) < 12) continue;
    const x = (i / 3) % width, y = Math.floor(i / 3 / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + 1);
    bottom = Math.max(bottom, y + 1);
  }
  if (!right) return { unchanged: true };
  left = Math.max(0, left - 16);
  top = Math.max(0, top - 16);
  right = Math.min(width, right + 16);
  bottom = Math.min(height, bottom + 16);
  if ((right-left) * (bottom-top) >= width * height * 0.85) return { jpeg };
  return cropFrame(jpeg, [left / width, top / height, (right-left) / width, (bottom-top) / height], maxSize);
}

/** Keep image bytes off the command line and out of temporary OCR files. */
export async function readWords(jpeg) {
  const run = (args, input) => new Promise(resolve => {
    const child = execFile('tesseract', args, {
      timeout: 4500, killSignal: 'SIGKILL', maxBuffer: 512 * 1024, windowsHide: true,
      env: { ...process.env, OMP_THREAD_LIMIT: '1' },
    }, (error, stdout) => resolve(error ? null : stdout));
    child.stdin?.on('error', () => {}).end(input);
  });
  const available = (await run(['--list-langs']))?.split(/\s+/);
  const language = ['pol', 'eng'].filter(lang => available?.includes(lang)).join('+');
  if (!language) return { unavailable: true };
  const output = await run(['stdin', 'stdout', '-l', language, '--psm', '11', 'tsv'], jpeg);
  if (!output) return { unavailable: true };
  const words = [];
  for (const line of output.split(/\r?\n/)) {
    const row = line.split('\t');
    if (row[0] !== '5' || !(Number(row[10]) >= 50) || !row[11]?.trim()) continue;
    const rect = row.slice(6, 10).map(Number);
    if (!rect.every(Number.isSafeInteger) || rect[0] < 0 || rect[1] < 0 || rect[2] <= 0 || rect[3] <= 0) continue;
    if (words.length === 100) return { language, words, truncated: true };
    words.push({ text: row[11].trim().slice(0, 80), rect });
  }
  return { language, words };
}
