// Fed Decoded agents.
//
// Writer: drafts the notes for one comparison. It works with tools: it reads the statements,
// runs the comparison, searches earlier statements, checks its own quotes, then submits a draft.
// Hard checks (code, not judgment) run on every draft.
// Reviewer: a senior Fed economist / chief strategist. It never writes; it scores the draft
// against a fixed rubric and either approves it or sends specific fixes back to the writer.
// The two go back and forth until the reviewer approves, up to MAX_ROUNDS drafts.
// If that limit is reached, the notes are not published and the run reports an escalation.

import { typo, hardChecks, quotesNotFound } from "./fed.mjs";

import { llm, pickModels } from "./llm.mjs";

export const MAX_ROUNDS = 10;

// ---------- prompts ----------
const WRITER_SYSTEM = `You write the notes for Fed Decoded, a site that compares each FOMC statement with the one before it.
Your readers are everyday investors who want to understand the Fed properly. Write like a good Wall Street Journal or Financial Times explainer: clear enough for a non-specialist, precise enough that a professional finds nothing wrong or dumbed down.
- Concise. Say each thing once.
- Plain but professional: short, clear sentences in a measured tone. No slang, no hype, no talking down.
- Use the correct terms (federal funds rate, dissent, Treasury yields, balance sheet). Do not define them in the notes; the site has a separate glossary.
- In why_it_matters, give the real mechanism: what the change signals about policy, and how it reaches markets or households (for example, two-year Treasury yields, loan and card rates, savings, mortgages). Be specific rather than general.

Work with your tools: read the comparison, search earlier statements when a phrase may have history, check your quotes, then call submit_draft.
A senior reviewer will read your draft and may send it back with fixes. Address every point they raise, then submit again.

Rules for the notes:
- Explain; never forecast. Do not say what the Fed will do next or where markets will go. No investment advice.
- Put in double quotes only words copied exactly from one of the two statements being compared. No other words in quotes.
- Use "a quarter point", never "basis points" or "bp". Write rate ranges like 4.00%–4.25%.
- No filler such as "Markets typically read this as". Be concrete: the rate, the vote, the wording.
- Never claim anyone reviewed, checked or approved the notes.
- Do not read more into the wording than it supports. If the statement gives no reason, say so.
- Each field is one to three sentences.

For every paragraph that changed, was added or was removed, write a note with:
- headline: under 10 words; names the change so the reader can match it to the redline.
- what_it_means: what the Fed is now saying about the economy or policy. Translate the change into the Committee's view; where several edits make one point, combine them.
- why_it_matters: what it signals for the policy path, and how it reaches markets or households.
Notes do not carry a hawkish or dovish label; the stance score below covers the statement as a whole.
Length: as long as each point needs and no longer. Most fields take one to three sentences.

The redline on the page already shows the old and new wording, so do not restate it. Quote at most one key phrase per note.

what_it_means:
- Give the Fed's own judgement, not its effect on markets or people; that belongs in why_it_matters.
- Match the strength of the wording: "some signs of stabilization" is not "stable".
- Do not supply motives. If the statement gives no reason for a change, do not invent one.

why_it_matters, in this order:
1. The signal for the policy path: whether the bar for the next move is higher or lower. Direction only; no timing or size.
2. The transmission: how it reaches markets or households (for example, two-year Treasury yields, mortgage, loan and card rates, savings). Include this only where it genuinely applies.
3. Context, only where it changes the weight of the change: when the phrase last appeared, whether the move was expected, whether a dissenter is a Governor.
Guardrails:
- No forecasts: say "raises the bar for another cut", never "the Fed will not cut" or "stocks will rise".
- No investment advice.
- No generic lines that would fit any note ("this is important for markets", "investors will watch closely").
- Must add something what_it_means does not say. If deleting it would lose nothing, rewrite it.
- For technical changes (balance sheet operations, implementation details), say plainly that the rate outlook is unchanged and name the market it does affect. Do not inflate it.

Housekeeping edits (dates, grammar, style only): write a note with the headline "No substantive change", one line in what_it_means saying what was edited, and why_it_matters saying it carries no policy signal.
A note on an unchanged paragraph is optional; add one only when its sameness matters.
Also: summary and stance_score.
- summary: at most two short sentences, under 50 words in all: the decision and the single most important change. No list of every edit.
- stance_score: an integer from -100 (much more dovish than the previous statement) through 0 (no shift) to 100 (much more hawkish). Base it on how markets and commentators actually read this statement, as given in the market brief, and on the statement itself.

The notes explain this statement only. Do not bring in other releases from the same day (the projections or "dot plot", the press conference, the minutes) or market moves after the release, even if the market brief mentions them.

If you are given a market brief (what markets and commentators said about this statement), use it to judge whether the decision was expected and how the change was read. Do not copy its wording, do not quote or name its sources in the notes, and do not report market moves as fact unless the brief gives them.`;

const REVIEWER_SYSTEM = `You are the most exacting reader of Federal Reserve communications there is: a former senior economist at the Federal Reserve Board who helped draft FOMC statements, and since then chief US economist and strategist at a leading bank. You have read every statement since 1994 and you know what each change of wording has signalled.

You are reviewing notes that explain one FOMC statement against the previous one, for a public website written for everyday investors. You do not rewrite the notes. You judge them and say precisely what must change.

Check every note and the summary against this rubric:
1. Accuracy: every fact matches the two statements (decision, rate range, vote, names, wording).
2. Policy reading: the stance score, the summary and each why_it_matters match how a Fed insider would read the change, and how markets and commentators read it where a market brief is given. Flag anything too strong or too weak, and a stance score that disagrees with the brief without a good reason.
3. No overreach: nothing draws on releases other than this statement (the projections or "dot plot", the press conference); nothing claims more than the wording supports (for example, "some signs of stabilization" written as "stable"); no motives the statement does not give; no forecasts; no investment advice.
4. Quotes: only exact wording from the two statements appears in quotation marks.
5. Context: where a phrase has history (for example, it appeared or was dropped in an earlier statement), the note uses it correctly or misses something important.
6. Clarity and register: the summary is at most two short sentences. Every sentence makes sense on its own and every term is used correctly for the US (for example, Treasuries, not gilts or bunds); flag any garbled or wrong term as must_fix. a non-specialist can follow it and a professional finds nothing imprecise or dumbed down. Concise, each point made once; notes do not restate the old and new wording (the page shows it); why_it_matters adds something what_it_means does not; correct terms used without defining them (the site has a glossary); why_it_matters gives a specific mechanism, not a generic line; no filler.

Score all six criteria from 1 to 5. A 5 means you looked for problems on that criterion and found none.
Mark every issue with a severity:
- "must_fix": a factual error, a stance score that is clearly off or points the wrong way, overreach (a claim, motive or forecast the wording does not support), a misquote, or something a careful reader would be misled by.
- "suggestion": wording, style, order, or a point that would be nice to add. Suggestions are recorded but do not send the draft back.
Approve only when you would put your own name on the notes, that is, when no must_fix issue is left.

If you are shown your reviews of earlier rounds:
- First check each earlier must_fix issue: is it fixed? Say so in observations.
- Stay consistent. Do not reverse a judgement you made in an earlier round (for example, how hawkish the statement is) unless it was plainly wrong; if you do reverse one, say why in the issue.
- Do not hold back a draft for new points you could have raised before. From round 3 on, raise a new issue only if it is must_fix.
Whether or not you approve, list in "observations" at least two specific things you checked and how they held up (for example, a quote you verified, a stance judgement you tested against the history). This shows your work; a review with no observations is rejected.
Answer with JSON only:
{"approved": false, "scores": {"accuracy": 1-5, "policy_reading": 1-5, "overreach": 1-5, "quotes": 1-5, "context": 1-5, "clarity": 1-5}, "observations": ["..."], "issues": [{"where": "summary | note 2 | stance_score", "severity": "must_fix | suggestion", "problem": "...", "fix": "..."}]}`;

// ---------- tools for the writer ----------
// cards is a list (not a keyed object) because Gemini's function schemas do not allow free-form keys.
const WRITER_TOOLS = [
  { name: "get_comparison", description: "The two statements being compared, aligned paragraph by paragraph and numbered, with each paragraph's status (changed, added, removed, unchanged), plus facts read from the new statement. Use the numbers in your notes.", parameters: { type: "object", properties: {} } },
  { name: "search_statements", description: "Search every statement on file for a phrase. Returns each date that contains it and the sentence it appears in. Use it to see when wording first appeared or was dropped.", parameters: { type: "object", properties: { phrase: { type: "string" } }, required: ["phrase"] } },
  { name: "check_quotes", description: "Check text you plan to use: returns every quoted passage that is not word for word in either of the two statements being compared.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "submit_draft", description: "Submit the full draft for review.", parameters: { type: "object", properties: {
    summary: { type: "string" }, stance_score: { type: "integer" },
    cards: { type: "array", description: "One note per paragraph.", items: { type: "object", properties: {
      n: { type: "string", description: "Paragraph number from get_comparison." },
      headline: { type: "string" }, what_it_means: { type: "string" }, why_it_matters: { type: "string" },
      },
      required: ["n", "headline", "what_it_means", "why_it_matters"] } } },
    required: ["summary", "stance_score", "cards"] } },
];

// Accept either the list form or a keyed object, return the keyed object the site uses.
function toDraft(input) {
  const d = { ...input };
  if (Array.isArray(d.cards)) d.cards = Object.fromEntries(d.cards.map(({ n, ...c }) => [String(n), c]));
  if (typeof d.stance_score === "string" && /^-?\d+$/.test(d.stance_score.trim())) d.stance_score = Number(d.stance_score);
  if (typeof d.stance_score === "number") d.stance_score = Math.round(d.stance_score);
  return d;
}

function runTool(name, input, ctx) {
  if (name === "get_comparison") return JSON.stringify({ previous_date: ctx.cmp.fromDate, new_date: ctx.cmp.toDate, facts: ctx.cmp.facts, paragraphs: ctx.cmp.pairs }, null, 1);
  if (name === "search_statements") {
    const q = String(input.phrase || "").toLowerCase();
    if (q.length < 3) return "Phrase too short.";
    const hits = [];
    for (const [date, paras] of Object.entries(ctx.data.statements)) {
      for (const p of paras) for (const s of p.split(/(?<=\.)\s+/)) if (s.toLowerCase().includes(q)) hits.push({ date, sentence: s });
    }
    return hits.length ? JSON.stringify(hits.slice(0, 30), null, 1) : "Not found in any statement on file.";
  }
  if (name === "check_quotes") {
    const missing = quotesNotFound(input.text, ctx.cmp.sources);
    return missing.length ? `Not found word for word: ${missing.map((m) => `"${m}"`).join(", ")}` : "All quotes found.";
  }
  return `Unknown tool ${name}`;
}

// ---------- the loop ----------
// Conversation is kept in a neutral form: {role:"user",text} | {role:"assistant",text,calls} | {role:"tool",results}.
// ---------- market brief: how markets and commentators read the statement (web search) ----------
// One separate call: DeepSeek's server-side web search cannot be combined with our own tools in the same request.
const RESEARCH_SYSTEM = `You research how one FOMC statement was received. Search the web for news coverage and analyst commentary published around the release.
Report briefly, in plain English:
1. Was the decision expected beforehand?
2. Did markets and commentators read the statement as more hawkish, more dovish or about the same as the previous one, and why? Note any disagreement.
3. Which wording changes did they focus on?
Give facts and readings only, no advice, at most 200 words. Do not invent anything the sources do not say; if coverage is thin, say so.`;

export async function marketBrief(cmp, log = console.log) {
  if (!process.env.DEEPSEEK_API_KEY || process.env.FED_MOCK || process.env.MARKET_BRIEF === "off") return null;
  try {
    const out = await llm({ model: [process.env.RESEARCH_MODEL || "deepseek-flash"], system: RESEARCH_SYSTEM, role: "research",
      convo: [{ role: "user", text: `How did markets and analysts read the FOMC statement released on ${cmp.toDate} (decision: ${cmp.facts.decision_label}, ${cmp.facts.rate_range}), compared with the statement of ${cmp.fromDate}?` }],
      serverTools: [{ type: "deepseek_web_search" }] });
    const sources = (out.sources || []).slice(0, 12);
    log(`Market brief: ${sources.length} source(s) found.`);
    return out.text ? { text: out.text.trim(), sources } : null;
  } catch (e) {
    log(`Market brief skipped (${String(e.message).slice(0, 160)}).`);
    return null;
  }
}

export async function writeNotes(data, cmp, log = console.log) {
  const models = await pickModels();
  log(`Writer: ${models.writer[0]}. Reviewer: ${models.reviewer[0]} (fallbacks: ${models.reviewer.slice(1, 4).join(", ") || "none"}).`);
  const ctx = { data, cmp };
  const transcript = [];
  const brief = await marketBrief(cmp, log);
  if (brief) transcript.push({ stage: "market_brief", brief: brief.text, sources: brief.sources });
  const convo = [{ role: "user", text: `Write the notes for the FOMC statement of ${cmp.toDate}, compared with ${cmp.fromDate}. Start with get_comparison.${brief ? `\n\nMarket brief (from a web search; for judgement only, see your rules):\n${brief.text}` : ""}` }];
  let round = 0, toolCalls = 0, writerUsed = "", reviewerUsed = "";

  while (round < MAX_ROUNDS && toolCalls <= 80) {
    const out = await llm({ model: models.writer, system: WRITER_SYSTEM, convo, tools: WRITER_TOOLS });
    writerUsed = out.model || writerUsed;
    convo.push({ role: "assistant", text: out.text, calls: out.calls, reasoning: out.reasoning });
    if (!out.calls.length) { convo.push({ role: "user", text: "Use your tools, and finish by calling submit_draft with the full draft." }); toolCalls += 1; continue; }

    const results = [];
    for (const call of out.calls) {
      toolCalls += 1;
      if (call.name !== "submit_draft") { results.push({ id: call.id, name: call.name, content: runTool(call.name, call.input, ctx) }); continue; }

      round += 1;
      const draft = toDraft(call.input);
      const errs = hardChecks(draft, cmp);
      if (errs.length) {
        log(`Round ${round}: hard checks failed (${errs.length}).`);
        transcript.push({ round, stage: "hard_checks", passed: false, errors: errs });
        results.push({ id: call.id, name: call.name, error: true, content: `Draft rejected by the automatic checks. Fix all of these and submit again:\n- ${errs.join("\n- ")}` });
        continue;
      }

      const earlier = transcript.filter((t) => t.stage === "review");
      const review = await reviewDraft(models.reviewer, cmp, draft, earlier, brief);
      reviewerUsed = review.model || reviewerUsed;
      transcript.push({ round, stage: "review", model: review.model, approved: review.approved, scores: review.scores, observations: review.observations, issues: review.issues });
      const mustFix = review.issues.filter((x) => x.severity !== "suggestion"), suggestions = review.issues.filter((x) => x.severity === "suggestion");
      log(`Round ${round}: reviewer ${review.approved ? "approved" : `sent back ${mustFix.length} must-fix issue(s)`}${suggestions.length ? `, ${suggestions.length} suggestion(s)` : ""} ${JSON.stringify(review.scores)}`);
      if (review.approved) {
        const clean = (c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v === "string" ? typo(v) : v]));
        return {
          ok: true,
          analysis: {
            summary: typo(draft.summary), stance_score: draft.stance_score,
            cards: Object.fromEntries(Object.entries(draft.cards).map(([n, c]) => [n, clean(c)])),
            review: { approved: true, rounds: round, scores: review.scores, writer: writerUsed, reviewer: reviewerUsed, ...(suggestions.length ? { open_suggestions: suggestions.length } : {}) },
          },
          transcript,
        };
      }
      const list = (xs) => xs.map((x, i) => `${i + 1}. [${x.where}] ${x.problem} Fix: ${x.fix}`).join("\n");
      results.push({ id: call.id, name: call.name, content: `The reviewer sent the draft back. Fix every must-fix point, then submit the full draft again. Keep what the reviewer did not question.\nMust fix:\n${list(mustFix)}${suggestions.length ? `\n\nOptional suggestions (use your judgement):\n${list(suggestions)}` : ""}` });
    }
    convo.push({ role: "tool", results });
  }
  return { ok: false, transcript, rounds: round };
}

async function reviewDraft(model, cmp, draft, earlier = [], brief = null) {
  const text = [
    `Previous statement (${cmp.fromDate}) and new statement (${cmp.toDate}), aligned and numbered:`,
    JSON.stringify(cmp.pairs, null, 1),
    `Facts read from the new statement: ${JSON.stringify(cmp.facts)}`,
    ...(brief ? [`Market brief (how markets and commentators read this statement, from a web search):\n${brief.text}`] : []),
    ...(earlier.length ? [`Your reviews of earlier rounds of this draft (most recent last):`,
      JSON.stringify(earlier.map((t) => ({ round: t.round, scores: t.scores, issues: t.issues })), null, 1)] : []),
    `Draft notes to review${earlier.length ? ` (round ${earlier.at(-1).round + 1})` : ""}:`,
    JSON.stringify(draft, null, 1),
  ].join("\n\n");
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const out = await llm({ model, system: REVIEWER_SYSTEM, convo: [{ role: "user", text }], json: true, role: "reviewer" });
    try {
      const m = String(out.text).match(/\{[\s\S]*\}/);
      const r = m ? JSON.parse(m[0]) : null;
      const dims = ["accuracy", "policy_reading", "overreach", "quotes", "context", "clarity"];
      const observations = Array.isArray(r?.observations) ? r.observations.filter((o) => String(o).trim()) : [];
      if (r && typeof r.approved === "boolean" && observations.length >= 2 && dims.every((d) => Number.isFinite(Number(r.scores?.[d])))) {
        const issues = Array.isArray(r.issues) ? r.issues : [];
        const scores = Object.fromEntries(dims.map((d) => [d, Number(r.scores[d])]));
        // Code, not the model, decides approval: every criterion at 4 or above and no must-fix issue left.
        // An issue without a clear "suggestion" label counts as must-fix. Suggestions alone do not hold a draft back.
        for (const x of issues) x.severity = x.severity === "suggestion" ? "suggestion" : "must_fix";
        const lowScores = dims.filter((d) => scores[d] < 4);
        const approved = !lowScores.length && !issues.some((x) => x.severity === "must_fix");
        if (!approved && !issues.some((x) => x.severity === "must_fix")) issues.push({ where: "scores", severity: "must_fix", problem: `The reviewer scored ${lowScores.join(", ")} below 4 without naming a must-fix issue.`, fix: "Raise those parts of the notes to the reviewer's bar." });
        return { approved, scores, observations, issues, model: out.model };
      }
    } catch { /* retry */ }
  }
  throw new Error("The reviewer did not return a readable verdict.");
}
