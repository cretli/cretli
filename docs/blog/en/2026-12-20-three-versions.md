# One website, three versions of Cretli

I wanted to write a few lines about our latest changes. The first question stopped me. Which version does someone visiting the site today actually see?

The live footer said **0.4.0**. The HTML in the repository said **0.7.0**. We had released **0.8.0** two days earlier. Editing the footer would take a minute and leave me with the same puzzle next time.

## What does a passing test tell me?

The generator reads the version from `package.json`. Running `npm run docs:check` flagged exactly two stale files, the English and Polish homepages. Rebuilding brought both up to date.

The live site had a different layout altogether. The check compares generator output with files on disk. It can pass while readers are still looking at September’s release.

## What travels with a post?

The publishing instructions told me to upload a whole directory. Today it contains deployment notes alongside the pages. Tomorrow someone might leave a draft screenshot there. A project name in the corner is enough to give too much away.

So we assemble the bundle from scratch. Each post needs a place on the publication list. Replacing a screenshot changes its checksum. That only tells us the image changed. Someone still needs to look at it.

For the next release I’m keeping one more step. After deployment I’ll open the public site on my phone, check the footer and try to reach the latest post from there. That’s the check I was missing at the start.
