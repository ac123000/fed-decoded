# Fed Decoded

Every Fed statement, compared word by word and explained.

## How it stays current

- **The comparison is computed in the browser.** `core.js` lines up the paragraphs of two statements and finds every word added or removed. Nothing about the red and green markup is stored.
- **New statements are picked up automatically.** `.github/workflows/update.yml` runs every 10 minutes on weekday afternoons (Eastern). `scripts/update.mjs` checks federalreserve.gov for a statement dated today, and if it finds one it adds the text to `data.js`.
- **The notes are written by Claude and checked before they go up.** The script sends both statements to the Claude API, then rejects notes that quote words not found in either statement, skip a changed paragraph, use banned filler, or claim a human review. It retries up to three times. If the notes still fail, the comparison goes up without notes and the run is marked failed so you get an email.
- Vercel redeploys on every commit, so the site updates a few minutes after the Fed publishes.

## Setup

1. In GitHub: Settings → Secrets and variables → Actions → New repository secret. Name `ANTHROPIC_API_KEY`, value: your key from console.anthropic.com.
2. That's it. To test, open Actions → "Check for a new Fed statement" → Run workflow, enter a past date such as `2026-12-09` and tick "Test only".

## Manual runs

- Fetch a specific date: Run workflow with `date`.
- Rewrite the notes for a date already on file: Run workflow with `notes`.
- Locally: `node scripts/update.mjs --date 2027-01-27 --dry-run` (add `--mock-ai` to skip the API).

Statement text is from federalreserve.gov and is in the public domain. Fonts: EB Garamond (SIL Open Font License).
