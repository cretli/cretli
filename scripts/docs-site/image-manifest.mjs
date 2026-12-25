/**
 * website/docs/img/manifest.json lists two kinds of images: documentation screenshots, made all at
 * once by scripts/generate-doc-screenshots.mjs, and blog images with "source": "blog", added post by
 * post. Pure functions, so neither kind can lose the other one.
 */
const isBlog = entry => entry.source === 'blog';

function join(screenshots, blog) {
  const taken = new Set(screenshots.map(entry => entry.name));
  const clash = blog.find(entry => taken.has(entry.name));
  if (clash) throw Error('Image name used by both the documentation and the blog: ' + clash.name);
  return [...screenshots, ...blog];
}

/** The manifest after new documentation screenshots: they replace the old ones, blog images stay. */
export const withScreenshots = (current, screenshots) => join(screenshots, current.filter(isBlog));

/** The manifest with the images of one post. An entry left by an interrupted export is replaced. */
export function withPostImages(current, images) {
  const names = new Set(images.map(image => image.name));
  const added = images.map(({ name, width, height, bytes, sha256, generatedAt }) => ({ name, width, height, deviceScaleFactor: 1, bytes, sha256, generatedAt, source: 'blog' }));
  return join(current.filter(entry => !isBlog(entry)), [...current.filter(entry => isBlog(entry) && !names.has(entry.name)), ...added]);
}

export const formatManifest = manifest => JSON.stringify(manifest, null, 2) + '\n';
