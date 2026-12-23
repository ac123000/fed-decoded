// Entry point for the GitHub workflow.
//   SCHEDULED=true node scripts/run.mjs       (decision days only, set by the workflow) wait for today's
//                                             statement (up to POLL_MINUTES) and write its notes.
//   node scripts/run.mjs --date 2027-01-27    fetch the statement for one date
//   node scripts/run.mjs --rewrite 2026-12-09 rewrite the notes for one date on file
//   node scripts/run.mjs --rewrite all        rewrite every comparison the agents have not done yet (resumable)
//   node scripts/run.mjs --rewrite force-all  rewrite every comparison, even ones already done
// A rewrite can also be requested by committing .github/agent-request.json, e.g. {"rewrite":"all"}.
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

  let rewrite = opt("--rewrite", "REWRITE");
  const reqFile = path.join(ROOT, ".github", "agent-request.json");
  if (!rewrite && fs.existsSync(reqFile)) { try { rewrite = JSON.parse(fs.readFileSync(reqFile, "utf8")).rewrite || ""; } catch { /* ignore a bad request file */ } }

  // 1. New statement: only on FOMC decision days, read from the Fed's own calendar.
  // The workflow is scheduled only on FOMC decision days (see .github/workflows/agent.yml),
  // so a scheduled run simply checks today. --date / DATE checks one given date.
  const wanted = opt("--date", "DATE");
  let checkDates = [];
  if (wanted) checkDates = [wanted];
  else if (!args.includes("--rewrite") && !process.env.REWRITE && process.env.SCHEDULED === "true") checkDates = [etDate(new Date())];
  const pollUntil = Date.now() + Number(process.env.POLL_MINUTES || 0) * 60000;
  for (const d of checkDates) {
    if (data.statements[d]) { console.log(`${d}: already on file.`); continue; }
    let paras = await fetchStatement(d);
    while (!paras && Date.now() < pollUntil) {
      console.log(`${d}: statement not out yet; checking again in 2 minutes.`);
      await new Promise((r) => setTimeout(r, 120000));
      paras = await fetchStatement(d);
    }
    if (!paras) { console.log(`${d}: no FOMC statement published.`); continue; }
    console.log(`${d}: new statement, ${paras.length} paragraphs.`);
    data.statements[d] = paras;
    targets.push(d);
    changed = true;
  }

  // 2. Rewrites of notes already on file.
  if (rewrite) {
    const dates = Object.keys(data.statements).sort().slice(1);
    // "Done" means the agents agreed on it. A date that ran out of rounds (ok: false) is tried again.
    const done = (d) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "reviews", `${d}.json`), "utf8")).ok === true; } catch { return false; } };
    // "all" (and "force-all") rewrites every meeting. "missing" only does the ones the agents have not agreed on yet.
    const list = rewrite === "all" || rewrite === "force-all" ? dates : rewrite === "missing" ? dates.filter((d) => !done(d)) : [rewrite];
    for (const d of list) if (!data.statements[d]) throw new Error(`No statement on file for ${d}.`);
    if (rewrite === "missing" && !list.length) console.log("Rewrite: every comparison has already been done by the agents.");
    for (const d of list) if (!targets.includes(d)) targets.push(d);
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
      // Keep the version being replaced, so old and new notes can be compared later.
      if (data.analysis[d] && !DRY) {
        const old = data.analysis[d];
        data.history = data.history || {};
        (data.history[d] = data.history[d] || []).push({
          replaced_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
          source: old.review ? `agent (writer ${old.review.writer || "?"}, reviewer ${old.review.reviewer || "?"}, ${old.review.rounds} round(s))` : "hand-written",
          analysis: old,
        });
      }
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
