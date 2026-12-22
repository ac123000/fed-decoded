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

export const MAX_ROUNDS = 10;
const WRITER_MODEL = process.env.WRITER_MODEL || "claude-sonnet-5-5";
const REVIEWER_MODEL = process.env.REVIEWER_MODEL || "claude-opus-5-5";

// ---------- prompts ----------
const WRITER_SYSTEM = `You write the notes for Fed Decoded, a site that compares each FOMC statement with the one before it.
Readers range from people new to markets to finance professionals. Write in plain, precise English.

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

For every paragraph that changed, was added or was removed, write a note: headline (under 10 words), what_changed (old and new wording), plain_meaning, why_it_matters, tone ("hawkish", "dovish" or "neutral": the direction of this change), confidence ("high" or "medium").
A note on an unchanged paragraph is optional; add one only when its sameness matters.
Also: summary (one or two sentences: the decision and the most important change) and stance_score (integer, -100 much more dovish than the previous statement, 0 no shift, 100 much more hawkish).`;

const REVIEWER_SYSTEM = `You are the most exacting reader of Federal Reserve communications there is: a former senior economist at the Federal Reserve Board who helped draft FOMC statements, and since then chief US economist and strategist at a leading bank. You have read every statement since 1994 and you know what each change of wording has signalled.

You are reviewing notes that explain one FOMC statement against the previous one, for a public website read by both newcomers and professionals. You do not rewrite the notes. You judge them and say precisely what must change.

Check every note and the summary against this rubric:
1. Accuracy: every fact matches the two statements (decision, rate range, vote, names, wording).
2. Policy reading: hawkish/dovish labels and the stance score match how a Fed insider would read the change. Flag anything too strong or too weak.
3. No overreach: nothing claims more than the wording supports; no invented motives; no forecasts; no investment advice.
4. Quotes: only exact wording from the two statements appears in quotation marks.
5. Context: where a phrase has history (for example, it appeared or was dropped in an earlier statement), the note uses it correctly or misses something important.
6. Clarity: a careful newcomer can follow it; no jargon without a plain explanation; no filler.

Approve only when you would put your own name on the notes. If anything needs fixing, do not approve.
Answer with JSON only:
{"approved": false, "scores": {"accuracy": 1-5, "policy_reading": 1-5, "overreach": 1-5, "clarity": 1-5}, "issues": [{"where": "summary | note 2 | stance_score", "problem": "...", "fix": "..."}]}`;

// ---------- tools for the writer ----------
const WRITER_TOOLS = [
  { name: "get_comparison", description: "The two statements being compared, aligned paragraph by paragraph and numbered, with each paragraph's status (changed, added, removed, unchanged), plus facts read from the new statement. Use the numbers as note keys.", input_schema: { type: "object", properties: {} } },
  { name: "search_statements", description: "Search every statement on file for a phrase. Returns each date that contains it and the sentence it appears in. Use it to see when wording first appeared or was dropped.", input_schema: { type: "object", properties: { phrase: { type: "string" } }, required: ["phrase"] } },
  { name: "check_quotes", description: "Check text you plan to use: returns every quoted passage that is not word for word in either of the two statements being compared.", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "submit_draft", description: "Submit the full draft for review.", input_schema: { type: "object", properties: {
    summary: { type: "string" }, stance_score: { type: "integer" },
    cards: { type: "object", description: "Keys are paragraph numbers as strings.", additionalProperties: { type: "object", properties: {
      headline: { type: "string" }, what_changed: { type: "string" }, plain_meaning: { type: "string" }, why_it_matters: { type: "string" },
      tone: { type: "string", enum: ["hawkish", "dovish", "neutral"] }, confidence: { type: "string", enum: ["high", "medium"] } },
      required: ["headline", "plain_meaning", "why_it_matters", "tone"] } } },
    required: ["summary", "stance_score", "cards"] } },
];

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

// ---------- Claude API ----------
async function claude({ model, system, messages, tools, max_tokens = 8000 }) {
  if (process.env.FED_MOCK) return mock({ system, messages, tools });
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set");
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens, system, messages, ...(tools ? { tools } : {}) }),
    });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await new Promise((r) => setTimeout(r, 5000 * attempt)); continue; }
    throw new Error(`Claude API ${res.status}: ${(await res.text()).slice(0, 400)}`);
  }
}
const textOf = (resp) => resp.content.filter((c) => c.type === "text").map((c) => c.text).join("");
const parseJson = (s) => { const m = String(s).match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; };

// ---------- the loop ----------
export async function writeNotes(data, cmp, log = console.log) {
  const ctx = { data, cmp };
  const transcript = [];
  const messages = [{ role: "user", content: `Write the notes for the FOMC statement of ${cmp.toDate}, compared with ${cmp.fromDate}. Start with get_comparison.` }];
  let round = 0, toolCalls = 0;

  while (round < MAX_ROUNDS) {
    const resp = await claude({ model: WRITER_MODEL, system: WRITER_SYSTEM, messages, tools: WRITER_TOOLS });
    messages.push({ role: "assistant", content: resp.content });
    const uses = resp.content.filter((c) => c.type === "tool_use");
    if (!uses.length) { messages.push({ role: "user", content: "Use your tools, and finish by calling submit_draft." }); if (++toolCalls > 40) break; continue; }

    const results = [];
    for (const u of uses) {
      toolCalls += 1;
      if (u.name !== "submit_draft") { results.push({ type: "tool_result", tool_use_id: u.id, content: runTool(u.name, u.input, ctx) }); continue; }

      round += 1;
      const draft = u.input;
      const errs = hardChecks(draft, cmp);
      if (errs.length) {
        log(`Round ${round}: hard checks failed (${errs.length}).`);
        transcript.push({ round, stage: "hard_checks", passed: false, errors: errs });
        results.push({ type: "tool_result", tool_use_id: u.id, is_error: true, content: `Draft rejected by the automatic checks. Fix all of these and submit again:\n- ${errs.join("\n- ")}` });
        continue;
      }

      const review = await reviewDraft(cmp, draft);
      transcript.push({ round, stage: "review", approved: review.approved, scores: review.scores, issues: review.issues });
      log(`Round ${round}: reviewer ${review.approved ? "approved" : `sent back ${review.issues.length} issue(s)`} ${JSON.stringify(review.scores)}`);
      if (review.approved) {
        const clean = (c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v === "string" ? typo(v) : v]));
        return {
          ok: true,
          analysis: {
            summary: typo(draft.summary), stance_score: draft.stance_score,
            cards: Object.fromEntries(Object.entries(draft.cards).map(([n, c]) => [n, { confidence: "medium", ...clean(c) }])),
            review: { approved: true, rounds: round, scores: review.scores, writer: WRITER_MODEL, reviewer: REVIEWER_MODEL },
          },
          transcript,
        };
      }
      results.push({ type: "tool_result", tool_use_id: u.id, content: `The reviewer sent the draft back. Address every point, then submit the full draft again:\n${review.issues.map((x, i) => `${i + 1}. [${x.where}] ${x.problem} Fix: ${x.fix}`).join("\n")}` });
    }
    messages.push({ role: "user", content: results });
    if (toolCalls > 80) break;
  }
  return { ok: false, transcript, rounds: round };
}

async function reviewDraft(cmp, draft) {
  const content = [
    `Previous statement (${cmp.fromDate}) and new statement (${cmp.toDate}), aligned and numbered:`,
    JSON.stringify(cmp.pairs, null, 1),
    `Facts read from the new statement: ${JSON.stringify(cmp.facts)}`,
    `Draft notes to review:`,
    JSON.stringify(draft, null, 1),
  ].join("\n\n");
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const resp = await claude({ model: REVIEWER_MODEL, system: REVIEWER_SYSTEM, messages: [{ role: "user", content }], max_tokens: 4000 });
    try {
      const r = parseJson(textOf(resp));
      if (r && typeof r.approved === "boolean") return { approved: r.approved && !(r.issues || []).length, scores: r.scores || {}, issues: Array.isArray(r.issues) ? r.issues : [] };
    } catch { /* retry */ }
  }
  throw new Error("The reviewer did not return a readable verdict.");
}

// ---------- offline stand-in, for testing the loop without the API ----------
let mockReviews = 0;
function mock({ system, messages }) {
  if (system === REVIEWER_SYSTEM) {
    mockReviews += 1;
    const ok = process.env.FED_MOCK !== "reject" && mockReviews % 2 === 0; // send back the first draft, approve the second
    return { content: [{ type: "text", text: JSON.stringify(ok
      ? { approved: true, scores: { accuracy: 5, policy_reading: 5, overreach: 5, clarity: 4 }, issues: [] }
      : { approved: false, scores: { accuracy: 4, policy_reading: 3, overreach: 4, clarity: 4 }, issues: [{ where: "summary", problem: "Too vague.", fix: "Name the decision." }] }) }] };
  }
  const last = messages[messages.length - 1];
  const id = () => "t" + Math.random().toString(36).slice(2, 8);
  const sent = messages.filter((m) => m.role === "assistant").flatMap((m) => m.content).filter((c) => c.name);
  if (!sent.some((c) => c.name === "get_comparison")) return { content: [{ type: "tool_use", id: id(), name: "get_comparison", input: {} }] };
  const cmpText = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((c) => c.type === "tool_result" && String(c.content).includes('"paragraphs"')).content;
  const cmp = JSON.parse(cmpText);
  const cards = {};
  for (const p of cmp.paragraphs) if (p.status !== "unchanged") {
    const q = (p.current || p.previous).split(/[.:]/)[0];
    cards[p.n] = { headline: `${p.section} ${p.status}`, what_changed: `Now reads "${q}".`, plain_meaning: "Test note.", why_it_matters: "Test note.", tone: "neutral", confidence: "medium" };
  }
  const n = sent.filter((c) => c.name === "submit_draft").length;
  return { content: [{ type: "tool_use", id: id(), name: "submit_draft", input: { summary: n ? "The Fed changed its statement (test)." : "Test.", stance_score: 0, cards } }] };
}
