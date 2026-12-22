// Fed Decoded updater.
// 1. Looks for a new FOMC statement on federalreserve.gov.
// 2. Adds its text to data.js (the comparison itself is computed in the browser by core.js).
// 3. Asks Claude for the notes, checks them, and writes them to data.js.
//
// Usage:
//   node scripts/update.mjs                      check today and yesterday (US Eastern)
//   node scripts/update.mjs --date 2027-01-27    fetch the statement for one date
//   node scripts/update.mjs --notes 2027-01-27   rewrite the notes for a date already on file
//   add --dry-run to print the result without writing data.js
//   add --mock-ai to test the pipeline without calling the API
//
// Needs ANTHROPIC_API_KEY in the environment (a GitHub secret in the workflow).

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FL = createRequire(import.meta.url)(path.join(ROOT, "core.js"));
const DATA_FILE = path.join(ROOT, "data.js");
const MODEL = process.env.FED_MODEL || "claude-opus-5-5";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : process.env[name.replace(/^--/, "").toUpperCase()] || ""; };
const DRY = flag("--dry-run"), MOCK = flag("--mock-ai");

// ---------- data.js ----------
function loadData() {
  const src = fs.readFileSync(DATA_FILE, "utf8");
  const at = src.indexOf("const FL_DATA = ");
  const json = src.slice(at + "const FL_DATA = ".length).trim().replace(/;\s*$/, "");
  return { header: src.slice(0, at), data: JSON.parse(json) };
}
function saveData({ header, data }) {
  data.statements = Object.fromEntries(Object.entries(data.statements).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(DATA_FILE, header + "const FL_DATA = " + JSON.stringify(data, null, 1) + ";\n");
}

// ---------- text clean-up (same typography as the rest of the site) ----------
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d", ldquo: "\u201c", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m);
export const typo = (s) => s
  .replace(/\b(\d{1,2})\s*[\u2013-]\s*(\d{1,2})\b(?![\/\d-])/g, "$1\u2013$2")
  .replace(/%\s*[\u2013-]\s*(?=\d)/g, "%\u2013")
  .replace(/(\w)'(\w)/g, "$1\u2019$2");
const clean = (html) => typo(decode(html.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());

// ---------- fetch and parse a statement ----------
const urlFor = (iso) => `https://www.federalreserve.gov/newsevents/pressreleases/monetary${iso.replace(/-/g, "")}a.htm`;

export function parseStatement(html) {
  if (!/Federal Open Market Committee|FOMC/i.test(html)) return null;
  let body = html;
  const start = body.search(/id=["']article["']/i);
  if (start >= 0) body = body.slice(start);
  const paras = [];
  for (const m of body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = clean(m[1]);
    if (!t) continue;
    if (/^(For media inquiries|Implementation Note|Attachment)/i.test(t)) break;
    if (/^(For release at|For immediate release|Share|Last Update|Back to Top)/i.test(t)) continue;
    if (t.length < 40 && !/vote/i.test(t)) continue; // dates, bylines and other page furniture
    paras.push(t);
  }
  return paras.length >= 3 ? paras : null;
}

async function fetchStatement(iso) {
  const res = await fetch(urlFor(iso), { headers: { "User-Agent": "FedDecoded/1.0 (+https://github.com/ac123000/fed-decoded)" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`federalreserve.gov answered ${res.status} for ${iso}`);
  return parseStatement(await res.text());
}

const etDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);

// ---------- notes ----------
const STYLE = `You write the notes for Fed Decoded, a site that compares each FOMC statement with the one before it.
Readers range from people new to markets to finance professionals. Write in plain, precise English.

Rules:
- Explain; never forecast. Do not say what the Fed will do next or where markets will go.
- Put in double quotes only words copied exactly from one of the two statements. Do not put any other term in quotes.
- Use "a quarter point", not "25 basis points" or "25 bp". Write rate ranges like 4.00%–4.25%.
- No filler such as "Markets typically read this as". Be concrete: name the rate, the vote, the wording.
- Do not claim anyone reviewed or checked the notes.
- Do not read more into the wording than it supports. If the statement gives no reason, say so plainly rather than inventing one.
- Each field is one to three sentences.

For each paragraph that changed, was added or was removed, write a note with:
headline (under 10 words), what_changed (quote the old and new wording), plain_meaning, why_it_matters,
tone ("hawkish", "dovish" or "neutral": the direction of this change for policy), confidence ("high" or "medium").
A note on an unchanged paragraph is optional; include one only if its sameness matters.

Also write:
summary: one or two sentences on what the Fed decided and the most important change.
stance_score: an integer from -100 (much more dovish than the previous statement) to 100 (much more hawkish); 0 means no shift. A first hike after a long pause is around 60; a widely signalled move with softer wording is around 30.

Answer with JSON only, in this shape:
{"summary": "...", "stance_score": 0, "cards": {"1": {"headline": "...", "what_changed": "...", "plain_meaning": "...", "why_it_matters": "...", "tone": "neutral", "confidence": "high"}}}`;

function buildPrompt(fromDate, toDate, pairs, facts, example) {
  const list = pairs.map((p) => ({ n: p.n, section: p.section, status: p.status, previous: p.from_text || null, current: p.to_text || null }));
  return [
    `Previous statement: ${fromDate}. New statement: ${toDate}.`,
    `Facts read from the new statement: ${JSON.stringify(facts)}`,
    `Paragraphs, aligned and numbered (use these numbers as the keys of "cards"):\n${JSON.stringify(list, null, 1)}`,
    example ? `For tone and length, here is the analysis written for the previous comparison:\n${JSON.stringify(example, null, 1)}` : "",
  ].filter(Boolean).join("\n\n");
}

async function askClaude(system, messages) {
  if (MOCK) return mockAnswer(messages);
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 6000, system, messages }),
  });
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${(await res.text()).slice(0, 400)}`);
  const out = await res.json();
  return out.content.filter((c) => c.type === "text").map((c) => c.text).join("");
}

const norm = (s) => s.toLowerCase().replace(/[\u2018\u2019']/g, "'").replace(/[\u201c\u201d"]/g, '"').replace(/[\u2013\u2014-]/g, "-").replace(/\s+/g, " ");

export function checkAnalysis(a, pairs, sources) {
  const errs = [];
  if (!a || typeof a !== "object") return ["The answer is not a JSON object."];
  if (typeof a.summary !== "string" || !a.summary.trim()) errs.push("summary is missing.");
  if (!Number.isInteger(a.stance_score) || a.stance_score < -100 || a.stance_score > 100) errs.push("stance_score must be an integer from -100 to 100.");
  const cards = a.cards || {};
  const ns = new Set(pairs.map((p) => String(p.n)));
  for (const p of pairs) if (p.status !== "unchanged" && !cards[p.n]) errs.push(`No note for paragraph ${p.n} (${p.status}).`);
  const hay = norm(sources.join(" "));
  const texts = [a.summary];
  for (const [n, c] of Object.entries(cards)) {
    if (!ns.has(String(n))) { errs.push(`Note ${n} does not match any paragraph.`); continue; }
    const unchanged = pairs.find((p) => String(p.n) === String(n))?.status === "unchanged";
    for (const f of ["headline", "what_changed", "plain_meaning", "why_it_matters"]) {
      if (typeof c[f] !== "string" || !c[f].trim()) { if (!(unchanged && f === "what_changed")) errs.push(`Note ${n}: ${f} is missing.`); }
      else texts.push(c[f]);
    }
    if (!["hawkish", "dovish", "neutral"].includes(c.tone)) errs.push(`Note ${n}: tone must be hawkish, dovish or neutral.`);
    if (!["high", "medium"].includes(c.confidence)) c.confidence = "medium";
  }
  for (const t of texts) {
    if (/markets typically|basis points|\bbp\b/i.test(t || "")) errs.push(`Banned wording in: "${t.slice(0, 80)}"`);
    if (/\b(reviewed|checked) by\b/i.test(t || "")) errs.push(`Claims a human review: "${t.slice(0, 80)}"`);
    for (const m of String(t || "").matchAll(/["\u201c]([^"\u201c\u201d]+)["\u201d]/g)) {
      for (const piece of m[1].split(/\u2026|\.\.\./)) {
        const q = norm(piece).replace(/^[\s,.;:]+|[\s,.;:]+$/g, "");
        if (q && !hay.includes(q)) errs.push(`Quote not found in either statement: "${piece.trim()}"`);
      }
    }
  }
  return errs;
}

const parseJson = (s) => { const m = s.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; };

async function writeNotes(data, toDate) {
  const dates = Object.keys(data.statements).sort();
  const i = dates.indexOf(toDate);
  if (i < 1) throw new Error(`No earlier statement to compare ${toDate} with.`);
  const fromDate = dates[i - 1];
  const P = (d) => data.statements[d].map((t) => ({ label: FL.labelParagraph(t), text: t }));
  const pairs = FL.alignParagraphs(P(fromDate), P(toDate));
  const facts = FL.extractFacts(data.statements[toDate]);
  const sources = [...data.statements[fromDate], ...data.statements[toDate]];
  const messages = [{ role: "user", content: buildPrompt(fromDate, toDate, pairs, facts, data.analysis[fromDate]) }];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const answer = await askClaude(STYLE, messages);
    let a = null, errs;
    try { a = parseJson(answer); errs = checkAnalysis(a, pairs, sources); } catch (e) { errs = [`Could not parse JSON: ${e.message}`]; }
    if (!errs.length) {
      for (const c of Object.values(a.cards)) for (const k of Object.keys(c)) if (typeof c[k] === "string") c[k] = typo(c[k]);
      return { summary: typo(a.summary), stance_score: a.stance_score, cards: a.cards };
    }
    console.log(`Attempt ${attempt}: notes failed checks:\n- ${errs.join("\n- ")}`);
    messages.push({ role: "assistant", content: answer }, { role: "user", content: `Your answer failed these checks. Fix them and answer with the full JSON again:\n- ${errs.join("\n- ")}` });
  }
  return null;
}

// Offline stand-in for testing: quotes the statements exactly, so it passes the checks.
function mockAnswer(messages) {
  const list = JSON.parse(messages[0].content.match(/numbered \(use these numbers as the keys of "cards"\):\n([\s\S]*?)(\n\n|$)/)[1]);
  const cards = {};
  for (const p of list) if (p.status !== "unchanged") {
    const q = (p.current || p.previous).split(/[.:]/)[0];
    cards[p.n] = { headline: `${p.section} ${p.status}`, what_changed: `Now reads "${q}".`, plain_meaning: "Test note.", why_it_matters: "Test note.", tone: "neutral", confidence: "medium" };
  }
  return JSON.stringify({ summary: "Test summary.", stance_score: 0, cards });
}

// ---------- main ----------
async function main() {
  const file = loadData();
  const { data } = file;
  let changed = false, notesFailed = false;

  const notesOnly = opt("--notes");
  const targets = [];
  if (notesOnly) {
    if (!data.statements[notesOnly]) throw new Error(`No statement on file for ${notesOnly}.`);
    targets.push(notesOnly);
  } else {
    const wanted = opt("--date");
    const candidates = wanted ? [wanted] : [etDate(new Date()), etDate(new Date(Date.now() - 864e5))];
    for (const d of candidates) {
      if (data.statements[d]) { console.log(`${d}: already on file.`); continue; }
      const paras = await fetchStatement(d);
      if (!paras) { console.log(`${d}: no FOMC statement published.`); continue; }
      console.log(`${d}: new statement, ${paras.length} paragraphs.`);
      data.statements[d] = paras;
      targets.push(d);
      changed = true;
    }
  }

  for (const d of targets) {
    const a = await writeNotes(data, d);
    if (a) { data.analysis[d] = a; changed = true; console.log(`${d}: notes written (${Object.keys(a.cards).length}), stance ${a.stance_score}.`); }
    else { notesFailed = true; delete data.analysis[d]; console.log(`${d}: notes did not pass the checks; the comparison is published without notes.`); }
  }

  if (changed) {
    data.updated = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    if (DRY) console.log(JSON.stringify({ statements: targets.map((d) => data.statements[d]), analysis: targets.map((d) => data.analysis[d]) }, null, 1));
    else saveData(file);
  }
  if (notesFailed) process.exitCode = 3;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
