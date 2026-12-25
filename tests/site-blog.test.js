import test from 'node:test';
import assert from 'node:assert/strict';
import { generateOutputs } from '../scripts/build-docs-site.mjs';
import { readPost } from '../scripts/docs-site/blog.mjs';
import { privacyIssues } from '../scripts/docs-site/privacy.mjs';

const IMAGES = [{ name: 'wide', width: 1280, height: 720, deviceScaleFactor: 1 }, { name: 'phone', width: 780, height: 1688, deviceScaleFactor: 2 }];
const read = (body, { title = 'Title', lead = 'Introduction.' } = {}) => readPost('pl/post.md', `# ${title}\n\n${lead}\n\n${body}\n`, IMAGES);
const refuses = (code, body, start) => assert.throws(() => read(body, start), error => error.code === code && error.message.includes('pl/post.md'), body);

test('blog links both homepages, indexes, translations and sitemap', () => {
  const { outputs, errors } = generateOutputs();
  assert.deepEqual(errors, []);
  for (const lang of ['en', 'pl']) {
    const home = outputs.get(lang === 'en' ? 'index.html' : 'pl/index.html');
    const index = outputs.get('blog/' + lang + '/index.html');
    const post = index.match(/href="\/(blog\/[^"]+\.html)"/)[1];
    assert.ok(home.includes(post));
    assert.ok(outputs.get('sitemap.xml').includes(post));
    assert.ok(outputs.get(post).includes(post.replace('/' + lang + '/', lang === 'en' ? '/pl/' : '/en/')));
  }
});

test('public text fails closed without echoing the matched value', () => {
  for (const sample of ['login=sample-user', 'api_key%3Ddemo', 'Bearer abcdefghijkl', 'demo-shop', 'demo@host.invalid', 'https://user:pass@example.com']) {
    const issues = privacyIssues('post.md', sample);
    assert.ok(issues.length);
    assert.ok(!issues.join('').includes(sample));
  }
});

test('a post with an image, links and lists', () => {
  const { title, lead, body } = read('## Part\n\n- one **bold**\n- two `x`\n\n![A *wide* view](img/wide.png)\n\n1. [docs](/docs/pl/index.html)\n2. [site](https://example.org/a?b=1&c=2)\n\n![Phone](img/phone.png)', { title: 'A "b" & <c' });
  assert.equal(title, 'A &quot;b&quot; &amp; &lt;c');
  assert.equal(lead, 'Introduction.');
  assert.equal(body, '<h2>Part</h2>\n<ul>\n<li>one <strong>bold</strong></li>\n<li>two <code>x</code></li>\n</ul>\n'
    + '<p><img src="/docs/img/wide.png" alt="A wide view" width="1280" height="720" loading="lazy"></p>\n'
    + '<ol>\n<li><a href="/docs/pl/index.html">docs</a></li>\n<li><a href="https://example.org/a?b=1&amp;c=2">site</a></li>\n</ol>\n'
    + '<p><img src="/docs/img/phone.png" alt="Phone" width="390" height="844" loading="lazy"></p>\n');
});

test('escaped characters stay in the alternative text', () => {
  const alt = 'a [b] \\ "c" < d & *e* _f_ `g` ](h) <i>';
  const { body } = read(`![${alt.replace(/[\\[\]*_<&`]/g, '\\$&')}](img/wide.png)`);
  const shown = /alt="([^"]*)"/.exec(body)[1].replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  assert.equal(shown, alt);
});

test('images need a text and a place in the manifest', () => {
  for (const image of ['![](img/wide.png)', '![ ](img/wide.png)', '- ![](img/wide.png)', '[![](img/wide.png)](https://example.org/)']) refuses('image-text', image);
  for (const src of ['img/other.png', 'img/wide.jpg', '../img/wide.png', '/docs/img/wide.png', 'https://example.org/wide.png', 'data:image/png;base64,AAAA', '']) refuses('image', `![Text](${src})`);
});

test('links lead only to https or to this site', () => {
  for (const href of ['javascript:alert(1)', 'JavaScript:alert(1)', 'java&#115;cript:alert(1)', 'data:text/html,x', 'http://example.org/', 'mailto:x', '//example.org/', '/&#47;example.org/', '/\\example.org/', '/%5Cexample.org/',
    'https:example.org', 'https:///example.org', 'https://user:pass@example.org/', 'https://user@example.org/', 'docs/pl/index.html', '#part', '']) refuses('link', `See [this](${href}).`);
  refuses('link', '- **[deep](javascript:x)**');
});

test('an unfinished link or image is an error, also next to emphasis', () => {
  for (const text of ['[text](https://example.org', '[text](https://example.org/a b)', '![text](img/wide.png', '**text**](https://example.org)']) refuses('unfinished', text);
  read('Code may have it: `[text](`.');
});

test('raw HTML and code blocks are errors, inline code may show them', () => {
  for (const text of ['<b>bold</b>', 'a <br> b', '<div', '<!-- note -->', '- <script>x</script>', '![a <b>x</b>](img/wide.png)']) refuses('html', text);
  refuses('html', 'Text.', { lead: 'With <b>bold</b>.' });
  for (const text of ['```\ncode\n```', '~~~\ncode\n~~~', '  ```js\ncode\n  ```']) refuses('code-block', text);
  assert.equal(read('Use `<b>` and 1 < 2, a \\<b>.').body, '<p>Use <code>&lt;b&gt;</code> and 1 &lt; 2, a &lt;b&gt;.</p>\n');
});

test('a place of an image never stays as text, only inline code may show it', () => {
  for (const text of ['- ## Heading `\n[plik 1]\nEnd `', 'See [plik 1].', '## [plik 12]', '- **[ Plik 1 ]**', '\\[plik 1]']) refuses('place', text);
  assert.equal(read('Use `[plik 1]`.').body, '<p>Use <code>[plik 1]</code>.</p>\n');
});

test('a line between parts is not a nested list', () => {
  for (const line of ['* * *', '- - -', '---', '***']) assert.equal(read(`One.\n\n${line}\n\nTwo.`).body, '<p>One.</p>\n<hr>\n<p>Two.</p>\n');
});

test('the title and the introduction are plain text', () => {
  for (const text of ['With **bold**', 'With `code`', 'A [link](/docs/)', '![Image](img/wide.png)', 'An escaped \\*', '[plik 1]']) {
    refuses('plain-text', 'Text.', { title: text });
    refuses('plain-text', 'Text.', { lead: text });
  }
  for (const lead of ['- item', '1. item', '## Heading']) refuses('plain-text', 'Text.', { lead });
  assert.throws(() => readPost('pl/post.md', '# Title\n\nOnly an introduction.', IMAGES), { code: 'structure' });
  for (const text of ['Text.\n\n# Second title', '- # Section', '1. a\n   # Section', '- - # Section', ' # Section', '- #']) refuses('structure', text);
});
