// Entry point for the GitHub workflow.
//   node scripts/run.mjs                      look for a statement dated today or yesterday (US Eastern)
//   node scripts/run.mjs --date 2027-01-27    fetch the statement for one date
//   node scripts/run.mjs --rewrite 2026-12-09 rewrite the notes for one date on file
//   node scripts/run.mjs --rewrite all        rewrite the notes for every comparison on file
//   add --dry-run to change nothing
// Writes data.js, reviews/<date>.json (every round of the review), and ESCALATION.md when the
// writer and reviewer could not agree within the round limit.
import fs from "node:fs";
import path from "node:path";
import { ROOT, loadData, saveData, fetchStatement, etDate, comparison } from "./fed.mjs";
import { writeNotes, MAX_ROUNDS } from "./agent.mjs";
import { QuotaError } from "./llm.mjs";

const args = process.argv.slice(2);
const opt = (name, env) => { const i = args.indexOf(name); return (i >= 0 ? args[i + 1] : process.env[env]) || ""; };
const DRY = args.includes("--dry-run") || process.env.DRY_RUN === "true";

async function main() {
  const file = loadData();
  const { data } = file;
  const targets = [];
  let changed = false;

  const rewrite = opt("--rewrite", "REWRITE");
  if (rewrite) {
    const dates = Object.keys(data.statements).sort().slice(1);
    targets.push(...(rewrite === "all" ? dates : [rewrite]));
    for (const d of targets) if (!data.statements[d]) throw new Error(`No statement on file for ${d}.`);
  } else {
    const wanted = opt("--date", "DATE");
    for (const d of wanted ? [wanted] : [etDate(new Date()), etDate(new Date(Date.now() - 864e5))]) {
      if (data.statements[d]) { console.log(`${d}: already on file.`); continue; }
      const paras = await fetchStatement(d);
      if (!paras) { console.log(`${d}: no FOMC statement published.`); continue; }
      console.log(`${d}: new statement, ${paras.length} paragraphs.`);
      data.statements[d] = paras;
      targets.push(d);
      changed = true;
    }
  }

  const escalations = [];
  for (const d of targets) {
    const cmp = comparison(data, d);
    if (!cmp) continue;
    console.log(`\n${d} vs ${cmp.fromDate}: writing notes.`);
    let result;
    try { result = await writeNotes(data, cmp, (m) => console.log(`  ${m}`)); }
    catch (e) {
      if (!(e instanceof QuotaError)) throw e;
      console.log(`  ${e.message}\n  Stopping here; finished dates are saved. Run again tomorrow for the rest.`);
      break;
    }
    if (!DRY) {
      fs.mkdirSync(path.join(ROOT, "reviews"), { recursive: true });
      fs.writeFileSync(path.join(ROOT, "reviews", `${d}.json`), JSON.stringify({ date: d, compared_with: cmp.fromDate, ...result, analysis: undefined }, null, 1) + "\n");
    }
    if (result.ok) {
      data.analysis[d] = result.analysis;
      changed = true;
      console.log(`  Approved after ${result.analysis.review.rounds} round(s).`);
      if (!DRY) { data.updated = new Date().toISOString().replace(/\.\d+Z$/, "Z"); saveData(file); } // keep progress if a later date fails
    } else {
      console.log(`  No agreement after ${MAX_ROUNDS} rounds. Notes not published.`);
      escalations.push({ d, cmp, result });
    }
  }

  if (changed) data.updated = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  if (DRY) { console.log("\nDry run: nothing written."); return; }
  if (changed) saveData(file);

  if (escalations.length) {
    const body = escalations.map(({ d, cmp, result }) => {
      const last = [...result.transcript].reverse().find((t) => t.stage === "review");
      const lines = (last?.issues || []).map((x) => `- **${x.where}**: ${x.problem} _Fix:_ ${x.fix}`).join("\n");
      return `## ${d} (compared with ${cmp.fromDate})\n\nThe writer and the reviewer did not agree within ${MAX_ROUNDS} rounds. ${data.analysis[d] ? "The notes already on the site were left as they were." : "The comparison is on the site without notes."}\n\nThe reviewer's last objections:\n${lines || "- (none recorded; the drafts kept failing the automatic checks)"}\n\nEvery round is in \`reviews/${d}.json\`. To try again: Actions → "Fed Decoded agent" → Run workflow, with rewrite = ${d}.`;
    }).join("\n\n");
    fs.writeFileSync(path.join(ROOT, "ESCALATION.md"), `The Fed Decoded agents need you to take a look.\n\n${body}\n`);
    process.exitCode = 3;
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
