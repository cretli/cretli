/**
 * File type classification, MDI icon mapping and text buffer decoding
 * shared across chat attachment previews, workspace links and the Files panel.
 */

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg']);
const INLINE_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico']);
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv', '3gp']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac']);
const MARKDOWN_EXTS = new Set(['md', 'markdown']);
const HTML_EXTS = new Set(['html', 'htm']);
const JSON_EXTS = new Set(['json', 'jsonc', 'geojson']);
const JSONL_EXTS = new Set(['jsonl', 'ndjson']);
const CODE_EXTS = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'php', 'rb', 'go', 'rs', 'java',
  'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'sh', 'bash', 'zsh', 'ps1',
  'xml', 'xsl', 'css', 'scss', 'less', 'sql', 'yaml', 'yml',
  'toml', 'ini', 'conf', 'cfg', 'env', 'dockerfile', 'makefile', 'gradle', 'diff', 'patch',
]);
const TEXT_EXTS = new Set(['txt', 'log', 'rtf', 'rst', 'tex', 'nfo', 'readme', 'license']);
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar']);
const BINARY_EXTS = new Set([
  'bin', 'exe', 'dll', 'so', 'dylib', 'dmg', 'iso', 'img', 'wasm',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'sqlite', 'sqlite3', 'db', 'woff', 'woff2', 'ttf', 'otf', 'eot',
]);

const GENERIC_UPLOAD_FILE_RE = /^([a-f0-9-]{36})\.file\.([a-z0-9]{1,12})$/i;

const MIME_BY_EXT = Object.freeze({
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
});

/**
 * Infers a safe browser-previewable MIME type for a file path/name.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function mimeTypeForFilePath(filePath) {
  return MIME_BY_EXT[getFileExtension(filePath)] || '';
}

/**
 * Extracts a lowercase file extension (without leading dot) from a path or name.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function getFileExtension(filePath) {
  const clean = String(filePath || '').trim().split(/[?#]/)[0].replace(/\\/g, '/');
  const base = clean.split('/').pop() || '';
  if (!base) return '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Produces a readable display label for a file path or generated upload filename.
 *
 * @param {string} rawPath
 * @param {string} [preferredName]
 * @returns {string}
 */
export function formatFileDisplayName(rawPath, preferredName = '') {
  const explicit = String(preferredName || '').trim();
  if (explicit) return explicit;
  const clean = String(rawPath || '').trim().split(/[?#]/)[0].replace(/\\/g, '/');
  const base = clean.split('/').pop() || clean;
  const uploadMatch = base.match(GENERIC_UPLOAD_FILE_RE);
  if (uploadMatch) {
    return `${uploadMatch[1].slice(0, 8)}….${uploadMatch[2].toLowerCase()}`;
  }
  return base;
}

/**
 * Classifies a file by extension (and optional explicit mediaType from server).
 *
 * @param {string} filePath
 * @param {string} [mediaType]
 * @returns {{
 *   kind: 'csv'|'tsv'|'pdf'|'json'|'jsonl'|'markdown'|'html'|'image'|'video'|'audio'|'code'|'text'|'archive'|'binary',
 *   ext: string,
 *   badge: string,
 *   icon: string,
 *   inlineMedia: boolean,
 *   supportsParsedToggle: boolean,
 * }}
 */
export function classifyFile(filePath, mediaType = '') {
  const ext = getFileExtension(filePath);
  const explicitMedia = String(mediaType || '').toLowerCase();

  if (explicitMedia === 'pdf' || ext === 'pdf') {
    return { kind: 'pdf', ext: ext || 'pdf', badge: 'PDF', icon: 'mdi-file-pdf-box', inlineMedia: true, supportsParsedToggle: false };
  }
  if (explicitMedia === 'image' || IMAGE_EXTS.has(ext)) {
    return {
      kind: 'image',
      ext,
      badge: ext ? ext.toUpperCase() : 'IMG',
      icon: 'mdi-file-image-outline',
      inlineMedia: INLINE_IMAGE_EXTS.has(ext) || explicitMedia === 'image',
      supportsParsedToggle: false,
    };
  }
  if (explicitMedia === 'video' || VIDEO_EXTS.has(ext)) {
    return { kind: 'video', ext, badge: ext ? ext.toUpperCase() : 'VIDEO', icon: 'mdi-file-video-outline', inlineMedia: true, supportsParsedToggle: false };
  }
  if (explicitMedia === 'audio' || AUDIO_EXTS.has(ext)) {
    return { kind: 'audio', ext, badge: ext ? ext.toUpperCase() : 'AUDIO', icon: 'mdi-file-music-outline', inlineMedia: true, supportsParsedToggle: false };
  }
  if (ext === 'csv') {
    return { kind: 'csv', ext, badge: 'CSV', icon: 'mdi-file-delimited-outline', inlineMedia: false, supportsParsedToggle: true };
  }
  if (ext === 'tsv') {
    return { kind: 'tsv', ext, badge: 'TSV', icon: 'mdi-file-delimited-outline', inlineMedia: false, supportsParsedToggle: true };
  }
  if (JSON_EXTS.has(ext)) {
    return { kind: 'json', ext, badge: ext.toUpperCase(), icon: 'mdi-code-json', inlineMedia: false, supportsParsedToggle: true };
  }
  if (JSONL_EXTS.has(ext)) {
    return { kind: 'jsonl', ext, badge: ext.toUpperCase(), icon: 'mdi-code-json', inlineMedia: false, supportsParsedToggle: true };
  }
  if (MARKDOWN_EXTS.has(ext)) {
    return { kind: 'markdown', ext, badge: 'MD', icon: 'mdi-language-markdown-outline', inlineMedia: false, supportsParsedToggle: true };
  }
  if (HTML_EXTS.has(ext)) {
    return { kind: 'html', ext, badge: 'HTML', icon: 'mdi-language-html5', inlineMedia: false, supportsParsedToggle: true };
  }
  if (CODE_EXTS.has(ext)) {
    return { kind: 'code', ext, badge: ext.toUpperCase(), icon: 'mdi-file-code-outline', inlineMedia: false, supportsParsedToggle: false };
  }
  if (ARCHIVE_EXTS.has(ext)) {
    return { kind: 'archive', ext, badge: ext.toUpperCase(), icon: 'mdi-folder-zip-outline', inlineMedia: false, supportsParsedToggle: false };
  }
  if (BINARY_EXTS.has(ext)) {
    return { kind: 'binary', ext, badge: ext.toUpperCase(), icon: 'mdi-file-outline', inlineMedia: false, supportsParsedToggle: false };
  }
  if (TEXT_EXTS.has(ext)) {
    return { kind: 'text', ext, badge: ext.toUpperCase(), icon: 'mdi-file-document-outline', inlineMedia: false, supportsParsedToggle: false };
  }
  return {
    kind: 'text',
    ext,
    badge: ext ? ext.toUpperCase() : 'FILE',
    icon: 'mdi-file-document-outline',
    inlineMedia: false,
    supportsParsedToggle: false,
  };
}

/**
 * True when a file path supports a structured preview mode (Markdown, HTML, CSV/TSV, JSON/JSONL).
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function hasStructuredFilePreview(filePath) {
  return classifyFile(filePath).supportsParsedToggle;
}

/**
 * Decodes raw bytes as UTF-8, falling back to Windows-1250 for Central European CSV/text files
 * (for example bank exports) and flagging binary buffers that contain NUL bytes.
 *
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {{ text: string, encoding: string, binary: boolean }}
 */
export function decodeTextBuffer(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(0));
  const sampleLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return { text: '', encoding: 'binary', binary: true };
  }
  try {
    let text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.startsWith('\uFEFF')) text = text.slice(1);
    return { text, encoding: 'utf-8', binary: false };
  } catch {
    // Fall back to Windows-1250 (commonly used in Central European CSV exports), then ISO-8859-1.
    for (const encoding of ['windows-1250', 'iso-8859-1']) {
      try {
        const text = new TextDecoder(encoding).decode(bytes);
        return { text, encoding, binary: false };
      } catch {
        // Unsupported encoding label in this runtime — try next.
      }
    }
    return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8', binary: false };
  }
}

/**
 * Formats byte count into a compact human-readable label.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatFileBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
