import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import { allowLocalFileLinks, decorateMarkdownLinks } from '../app_front/lib/render-markdown.js';

function createMd() {
  return decorateMarkdownLinks(allowLocalFileLinks(new MarkdownIt({ html: false, linkify: true, breaks: true })));
}

test('inline code holding a schemeless URL with a path becomes a link', () => {
  const html = createMd().render('Zgoda na `shop.example.com/Integrations/oauthStart?pages=3`.');
  assert.match(
    html,
    /<a href="http:\/\/shop\.example\.com\/Integrations\/oauthStart\?pages=3" target="_blank" rel="noopener noreferrer"><code>shop\.example\.com\/Integrations\/oauthStart\?pages=3<\/code><\/a>/,
  );
});

test('inline code with an explicit https URL or www. prefix becomes a link', () => {
  const md = createMd();
  assert.match(md.render('`https://example.com`'), /<a href="https:\/\/example\.com" target="_blank"[^>]*><code>/);
  assert.match(md.render('`www.example.com`'), /<a href="http:\/\/www\.example\.com"[^>]*><code>/);
});

test('inline code with file names, identifiers or partial URLs stays plain code', () => {
  const md = createMd();
  for (const sample of ['README.md', 'run.sh', 'pages_read_user_content', '?pages=4', 'lib/render-markdown.js', 'see example.com/x now', 'mailto:a@example.com']) {
    const html = md.render(`\`${sample}\``);
    assert.doesNotMatch(html, /<a /, sample);
  }
});

test('web links open in a new tab, local file links do not', () => {
  const md = createMd();
  assert.match(md.render('[docs](https://example.com/docs)'), /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">docs<\/a>/);
  assert.match(md.render('see https://example.com'), /target="_blank"/);
  const local = md.render('[file](file:///tmp/a.txt)');
  assert.match(local, /<a href="file:\/\/\/tmp\/a\.txt">/);
  assert.doesNotMatch(local, /target=/);
  assert.equal(decorateMarkdownLinks(md), md);
});
