# Publishing the static site

Install Tesseract with English data for the final OCR check. Run `npm ci`, `npm run docs:build`, and `npm run docs:package` from the repository root. Upload only the contents of the new `site-output-*` directory printed by a successful package command. Never upload the working tree or the website source directory. There is no server runtime or third-party asset service.

The canonical origin is https://cretli.com. Configure that custom domain and HTTPS at the host, then configure its recommended DNS records with your DNS provider. Serve `index.html` for directory requests, preserve `/blog/en/`, `/blog/pl/`, `/docs/en/`, `/docs/pl/`, `/pl/`, and `/docs/img/`, and serve `/sitemap.xml` from the root. English is the default language.

`deploy/pages.yml.example` is an inert GitHub Pages template. Review the branch, permissions, environment and custom domain before manually placing it in `.github/workflows/`. Enable Pages with GitHub Actions in repository settings only when ready to publish. No workflow is enabled by this change.

Preview a build locally with any static file server rooted at `website/`. Publishing and DNS changes require a separate operator action. A deployment publishes only the product site; never deploy the Cretli runtime or its private runtime files as static content.

## Publishing a post

Keep drafts outside the public repository. Add reviewed translations under
`docs/blog/en/` and `docs/blog/pl/` with the same `YYYY-MM-DD-slug.md` name.
Use a single H1, a plain introductory paragraph, then paragraphs, H2 headings,
lists, links and images separated by blank lines. Add the filename without its extension to
`docs/blog/published.json`. The newest date leads both homepages.

- Lists: `- item` or `1. item`. A line: `---`. Emphasis and inline code work. Code blocks and raw
  HTML are errors.
- Links: `[text](https://…)` or `[text](/docs/en/index.html)`. Other addresses are
  errors.
- Images: `![alternative text](img/name.png)`, only PNG files from `docs/img` that are
  listed in `docs/img/manifest.json`. The alternative text is required. The size
  on the page comes from the manifest, and `npm run docs:package` checks the sum and
  reads the text in the image.

Blog images carry `"source": "blog"` in the manifest. `npm run docs:screenshots`
replaces the documentation screenshots and keeps these entries.

### Exporting from Crejt Studio

`node bin/studio.js export-blog <topic id> --to <this repository>`, run in the
Crejt Studio folder, saves an approved post here: both translations, the images,
their manifest entries and the position in `published.json`. It refuses to overwrite
anything and makes no commit. Then run `npm run docs:build` and
`npm run docs:package`, read the pages and check `git status`.

### Removing a post before it is committed

1. Delete `docs/blog/en/<name>.md` and `docs/blog/pl/<name>.md`.
2. Delete its images, `website/docs/img/blog-<name>-<12 characters>.png`, and their
   entries in `website/docs/img/manifest.json`. After the last hyphen there are only
   digits and letters a-f. A longer name, like `blog-<name>-mobile-….png`, belongs to
   another post.
3. Delete the name from `docs/blog/published.json`.
4. Run `npm run docs:build`. It deletes the pages of the post and refreshes the lists.
5. Delete the `site-output-*` directory made by `npm run docs:package`.

`git status` then shows the same as before the post was added. When a build reports an
image outside the manifest after new screenshots, remove the post this way and export
it again.

### Before publishing

Set `CRETLI_PRIVATE_TOKENS` locally to a comma-separated list of private names
and identifiers. Never commit that list. Check the source diff and read the
rendered pages before publishing. Automated checks only recognize known patterns.
Regenerate screenshots with `npm run docs:screenshots` and inspect them manually
before accepting updated hashes. After deployment verify the public version,
language links and newest post on a phone.
