# Fed Decoded

Every Fed statement, compared word by word and explained.

A static site: open `index.html`, no build step.

- `data.js` holds the FOMC statement texts (from federalreserve.gov, public domain) and the notes for each comparison.
- `core.js` aligns paragraphs and computes the word-level diff.
- Fonts: EB Garamond (SIL Open Font License).

Deploy: import this repository in Vercel with the framework preset "Other" and no build command.
