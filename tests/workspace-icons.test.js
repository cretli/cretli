import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { saveWorkspaceIcon, isWorkspaceImageIcon, isValidWorkspaceIconFileName, workspaceIconFile } = await import('../lib/workspace-icons.js');
const { sanitizeWorkspaceIcon, sanitizeWorkspaceSidebarConfig } = await import('../lib/persist/settings-sidebar.js');
const { renderWorkspaceMarkerHtml, workspaceIconImageUrl } = await import('../app_front/features/sidebar/sidebarWorkspaceMarker.js');
const { normalizeWorkspaceSidebarConfig } = await import('../app_front/app/appShell/workspaceHelpers.js');

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const TOKEN = 'img:0123456789abcdef01234567.png';

// Sanitizer keeps emoji (including ZWJ / flag tag sequences) and image tokens, rejects anything else that is long or path-like.
assert.equal(sanitizeWorkspaceIcon('🚀'), '🚀');
assert.equal(sanitizeWorkspaceIcon('👕'), '👕');
assert.equal(sanitizeWorkspaceIcon('🏴󠁧󠁢󠁥󠁮󠁧󠁿'), '🏴󠁧󠁢󠁥󠁮󠁧󠁿');
assert.equal(sanitizeWorkspaceIcon('👨‍👩‍👧‍👦'), '👨‍👩‍👧‍👦');
assert.equal(sanitizeWorkspaceIcon('a'.repeat(17)), '');
assert.equal(sanitizeWorkspaceIcon(TOKEN), TOKEN);
assert.equal(sanitizeWorkspaceIcon('img:../../etc/passwd.png'), '');
assert.equal(sanitizeWorkspaceIcon('img:0123456789abcdef01234567.svg'), '');
assert.equal(sanitizeWorkspaceSidebarConfig({ k: { icon: TOKEN } }).k.icon, TOKEN);
assert.equal(isWorkspaceImageIcon(TOKEN), true);
assert.equal(isValidWorkspaceIconFileName('../x.png'), false);
assert.throws(() => workspaceIconFile('/tmp', '../x.png'));

// Frontend sidebar config normalizer must preserve color and icon (emoji or uploaded image token).
{
  const normalized = normalizeWorkspaceSidebarConfig({
    'cretli:ws:a': { color: 'blue', icon: '👕', label: 'Shop' },
    'cretli:ws:b': { color: 'green', icon: TOKEN },
  });
  assert.equal(normalized['cretli:ws:a'].color, 'blue');
  assert.equal(normalized['cretli:ws:a'].icon, '👕');
  assert.equal(normalized['cretli:ws:b'].color, 'green');
  assert.equal(normalized['cretli:ws:b'].icon, TOKEN);
}

// Marker renders an <img> for a token and plain text for an emoji.
assert.equal(workspaceIconImageUrl(TOKEN), '/api/workspace-icons/0123456789abcdef01234567.png');
assert.equal(workspaceIconImageUrl('🚀'), '');
assert.match(renderWorkspaceMarkerHtml({ icon: TOKEN, color: 'blue' }, esc), /has-image[^>]*><img class="ws-icon-image" src="\/api\/workspace-icons\/0123456789abcdef01234567\.png"/);
assert.match(renderWorkspaceMarkerHtml({ icon: '🚀' }, esc), /has-icon[^>]*>🚀</);
assert.doesNotMatch(renderWorkspaceMarkerHtml({ icon: '🚀' }, esc), /has-image/);

// Upload: magic-byte sniff, downscale to PNG, content-addressed and idempotent.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-ws-icons-'));
try {
  await assert.rejects(saveWorkspaceIcon(dataDir, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), /Unsupported image format/);
  await assert.rejects(saveWorkspaceIcon(dataDir, Buffer.alloc(0)), /Empty image/);

  const { loadSharp } = await import('../lib/load-sharp.js');
  const sharp = await loadSharp();
  if (sharp) {
    const big = await sharp({ create: { width: 600, height: 600, channels: 4, background: { r: 10, g: 20, b: 200, alpha: 1 } } }).png().toBuffer();
    const first = await saveWorkspaceIcon(dataDir, big);
    assert.match(first.icon, /^img:[a-f0-9]{24}\.png$/);
    assert.equal(sanitizeWorkspaceIcon(first.icon), first.icon);
    const { filePath } = workspaceIconFile(dataDir, first.fileName);
    const meta = await sharp(fs.readFileSync(filePath)).metadata();
    assert.equal(meta.width, 256);
    const second = await saveWorkspaceIcon(dataDir, big);
    assert.equal(second.icon, first.icon, 'identical input yields the same token');
  }
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log('workspace-icons tests passed');
