import fs from 'node:fs';
import MarkdownIt from 'markdown-it';
import { privacyIssues } from './privacy.mjs';

const read = file => fs.readFileSync(new URL('../../docs/blog/' + file, import.meta.url), 'utf8');
const SYNTAX = ['heading', 'emphasis', 'backticks', 'image', 'link', 'list', 'hr', 'escape'];
const md = new MarkdownIt('zero').enable(SYNTAX);
// The built-in filter would turn a "javascript:" link into plain text. readPost refuses it instead.
md.validateLink = () => true;
// The same text read with HTML allowed, only to find the HTML that must not be there.
const withHtml = new MarkdownIt('zero', { html: true }).enable([...SYNTAX, 'html_block', 'html_inline']);
// Crejt Studio puts images in such places. A reader must never see one.
const PLACE = /\[\s*plik\s*\d+\s*\]/i;
const escape = md.utils.escapeHtml;
const href = (lang, slug = '') => '/blog/' + lang + '/' + (slug ? slug + '.html' : '');

/** Every token, also inside paragraphs, and inside the alternative text of images only when asked. */
const flat = (tokens, inImages = false) => tokens.flatMap(token => [token, ...(token.type === 'image' && !inImages ? [] : flat(token.children ?? [], inImages))]);

function isAllowedLink(href) {
  if (/\\|%5c/i.test(href)) return false;
  if (/^\/(?!\/)/.test(href)) return true;
  if (!/^https:\/\/[^/]/.test(href) || !URL.canParse(href)) return false;
  const { username, password } = new URL(href);
  return !username && !password;
}

/**
 * Reads one post, or throws an error whose `code` names the broken rule. `images` is the content of
 * website/docs/img/manifest.json. Crejt Studio calls this too, before it saves a post here.
 * @param {string} file name for the messages
 * @param {string} raw
 * @param {{ name: string, width: number, height: number, deviceScaleFactor?: number }[]} images
 * @returns {{ title: string, lead: string, body: string }} safe HTML
 */
export function readPost(file, raw, images) {
  const refuse = (code, reason) => { throw Object.assign(Error('Invalid post ' + file + ': ' + reason), { code }); };
  const [heading, lead, ...rest] = raw.replaceAll('\r\n', '\n').trim().split(/\n\n+/);
  if (!/^# .+$/.test(heading) || !lead || !rest.length || rest.some(p => /^# /m.test(p))) refuse('structure', 'needs one title, an introduction and a text');
  const title = heading.slice(2);
  const body = rest.join('\n\n');
  if (/^\s*(?:`{3}|~{3})/m.test(raw)) refuse('code-block', 'code blocks are not supported');
  if (flat(withHtml.parse(raw, {}), true).some(token => token.type.startsWith('html_'))) refuse('html', 'raw HTML');
  if (md.renderInline(title) !== escape(title) || md.render(lead) !== '<p>' + escape(lead) + '</p>\n') refuse('plain-text', 'the title and the introduction must be plain text');
  if (PLACE.test(title + '\n' + lead)) refuse('plain-text', 'an image in the title or the introduction');

  const tokens = md.parse(body, {});
  for (const token of flat(tokens)) {
    if (token.type === 'text' && token.content.includes('](')) refuse('unfinished', 'an unfinished link or image');
    // Also inside a list item, where the check of the paragraphs above does not see it.
    if (token.type === 'heading_open' && token.tag === 'h1') refuse('structure', 'a second title');
    if (token.type === 'text' && PLACE.test(token.content)) refuse('place', 'a place of an image left as text');
    if (token.type === 'link_open' && !isAllowedLink(token.attrGet('href'))) refuse('link', 'a link must start with https:// or /');
    if (token.type !== 'image') continue;
    if (!md.renderer.renderInlineAsText(token.children, md.options, {}).trim()) refuse('image-text', 'an image without alternative text');
    const name = /^img\/([a-z0-9-]+)\.png$/.exec(token.attrGet('src'))?.[1];
    const image = name && images.find(item => item.name === name);
    if (!image) refuse('image', 'an image outside website/docs/img/manifest.json');
    const scale = image.deviceScaleFactor || 1;
    token.attrSet('src', '/docs/img/' + name + '.png');
    token.attrSet('width', String(Math.round(image.width / scale)));
    token.attrSet('height', String(Math.round(image.height / scale)));
    token.attrSet('loading', 'lazy');
  }
  return { title: escape(title), lead: escape(lead), body: md.renderer.render(tokens, md.options, {}) };
}

export function blog(outputs, errors, lang, labels) {
  const pl = lang === 'pl';
  const other = pl ? 'en' : 'pl';
  const intro = pl ? 'O problemach, decyzjach i pracy nad Cretli.' : 'Problems and decisions behind Cretli.';
  const slugs = JSON.parse(read('published.json'));
  const images = JSON.parse(fs.readFileSync(new URL('../../website/docs/img/manifest.json', import.meta.url), 'utf8'));
  if (!slugs.length || new Set(slugs).size !== slugs.length) throw Error('Invalid publication list');
  const posts = slugs.sort().reverse().map(slug => {
    if (!/^\d{4}-\d\d-\d\d-[a-z0-9-]+$/.test(slug)) throw Error('Invalid blog slug');
    const file = lang + '/' + slug + '.md';
    const raw = read(file).replaceAll('\r\n', '\n').trim();
    errors.push(...privacyIssues(file, raw));
    const post = readPost(file, raw, images);
    const date = slug.slice(0, 10);
    const display = new Intl.DateTimeFormat(pl ? 'pl' : 'en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(date));
    return { slug, ...post, time: `<time datetime="${date}">${display}</time>` };
  });
  const card = post => `<article class="note">${post.time}<h2><a href="${href(lang, post.slug)}">${post.title}</a></h2><p>${post.lead}</p></article>`;
  function page(slug, title, description, content) {
    const url = href(lang, slug);
    outputs.set(url.slice(1) + (slug ? '' : 'index.html'), `<!doctype html>
<html lang="${lang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Cretli</title><meta name="description" content="${description}">
<link rel="canonical" href="https://cretli.com${url}">
<link rel="alternate" hreflang="${other}" href="https://cretli.com${href(other, slug)}">
<link rel="stylesheet" href="/docs/assets/docs.css">
<script>try{var t=localStorage.getItem('cretli-docs-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch{}</script>
</head><body>
<header class="site-header"><a class="brand" href="${pl ? '/pl/' : '/'}">Cretli</a><a href="${href(lang)}">Blog</a><a href="/docs/${lang}/">${labels.docs}</a><a hreflang="${other}" href="${href(other, slug)}">${pl ? 'English' : 'Polski'}</a><button type="button" class="theme-toggle">${labels.theme}</button></header>
<main class="journal">${content}</main>
<script src="/docs/assets/docs.js" defer></script></body></html>
`);
  }
  page('', 'Blog', intro, `<h1>Blog</h1><p class="lead">${intro}</p>${posts.map(card).join('')}`);
  for (const p of posts) page(p.slug, p.title, p.lead, `<article>${p.time}<h1>${p.title}</h1><p class="lead">${p.lead}</p>${p.body}</article><a href="${href(lang)}">← ${pl ? 'Wszystkie wpisy' : 'All posts'}</a>`);
  return card(posts[0]);
}
