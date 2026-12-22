// Shared helpers: data.js, federalreserve.gov fetching, typography and the hard checks.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FL = createRequire(import.meta.url)(path.join(ROOT, "core.js"));
const DATA_FILE = path.join(ROOT, "data.js");

// ---------- data.js ----------
export function loadData() {
  const src = fs.readFileSync(DATA_FILE, "utf8");
  const at = src.indexOf("const FL_DATA = ");
  const json = src.slice(at + "const FL_DATA = ".length).trim().replace(/;\s*$/, "");
  return { header: src.slice(0, at), data: JSON.parse(json) };
}
export function saveData({ header, data }) {
  data.statements = Object.fromEntries(Object.entries(data.statements).sort(([a], [b]) => a.localeCompare(b)));
  data.analysis = Object.fromEntries(Object.entries(data.analysis).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(DATA_FILE, header + "const FL_DATA = " + JSON.stringify(data, null, 1) + ";\n");
}

// ---------- typography (same as the rest of the site) ----------
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d", ldquo: "\u201c", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m);
export const typo = (s) => String(s)
  .replace(/\b(\d{1,2})\s*[\u2013-]\s*(\d{1,2})\b(?![\/\d-])/g, "$1\u2013$2")
  .replace(/%\s*[\u2013-]\s*(?=\d)/g, "%\u2013")
  .replace(/(\w)'(\w)/g, "$1\u2019$2");
const clean = (html) => typo(decode(html.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());

// ---------- federalreserve.gov ----------
export const urlFor = (iso) => `https://www.federalreserve.gov/newsevents/pressreleases/monetary${iso.replace(/-/g, "")}a.htm`;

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

export async function fetchStatement(iso) {
  const res = await fetch(urlFor(iso), { headers: { "User-Agent": "FedDecoded/1.0 (+https://github.com/ac123000/fed-decoded)" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`federalreserve.gov answered ${res.status} for ${iso}`);
  return parseStatement(await res.text());
}

export const etDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);

// ---------- one comparison ----------
export function comparison(data, toDate) {
  const dates = Object.keys(data.statements).sort();
  const i = dates.indexOf(toDate);
  if (i < 1) return null;
  const fromDate = dates[i - 1];
  const P = (d) => data.statements[d].map((t) => ({ label: FL.labelParagraph(t), text: t }));
  const pairs = FL.alignParagraphs(P(fromDate), P(toDate)).map((p) => ({ n: String(p.n), section: p.section, status: p.status, previous: p.from_text || null, current: p.to_text || null }));
  return { fromDate, toDate, pairs, facts: FL.extractFacts(data.statements[toDate]), sources: [...data.statements[fromDate], ...data.statements[toDate]] };
}

// ---------- hard checks: code, not judgment ----------
const norm = (s) => String(s).toLowerCase().replace(/[\u2018\u2019']/g, "'").replace(/[\u201c\u201d"]/g, '"').replace(/[\u2013\u2014-]/g, "-").replace(/\u2060/g, "").replace(/\s+/g, " ");

export function quotesNotFound(text, sources) {
  const hay = norm(sources.join(" "));
  const missing = [];
  for (const m of String(text || "").matchAll(/["\u201c]([^"\u201c\u201d]+)["\u201d]/g)) {
    for (const piece of m[1].split(/\u2026|\.\.\./)) {
      const q = norm(piece).replace(/^[\s,.;:]+|[\s,.;:]+$/g, "");
      if (q && !hay.includes(q)) missing.push(piece.trim());
    }
  }
  return missing;
}

export function hardChecks(a, cmp) {
  const errs = [];
  if (!a || typeof a !== "object") return ["The draft is not a JSON object."];
  if (typeof a.summary !== "string" || !a.summary.trim()) errs.push("summary is missing.");
  if (!Number.isInteger(a.stance_score) || a.stance_score < -100 || a.stance_score > 100) errs.push("stance_score must be an integer from -100 to 100.");
  const cards = a.cards || {};
  const byN = Object.fromEntries(cmp.pairs.map((p) => [p.n, p]));
  for (const p of cmp.pairs) if (p.status !== "unchanged" && !cards[p.n]) errs.push(`No note for paragraph ${p.n} (${p.status}).`);
  const texts = [a.summary];
  for (const [n, c] of Object.entries(cards)) {
    if (!byN[n]) { errs.push(`Note ${n} does not match any paragraph.`); continue; }
    for (const f of ["headline", "what_changed", "plain_meaning", "why_it_matters"]) {
      const optional = f === "what_changed" && byN[n].status === "unchanged";
      if (typeof c[f] !== "string" || !c[f].trim()) { if (!optional) errs.push(`Note ${n}: ${f} is missing.`); }
      else texts.push(c[f]);
    }
    if (!["hawkish", "dovish", "neutral"].includes(c.tone)) errs.push(`Note ${n}: tone must be hawkish, dovish or neutral.`);
  }
  for (const t of texts) {
    if (/markets typically|basis points|\bbp\b/i.test(t || "")) errs.push(`Banned wording in: "${String(t).slice(0, 80)}"`);
    if (/\b(reviewed|checked|approved) by\b/i.test(t || "")) errs.push(`Claims a review: "${String(t).slice(0, 80)}"`);
    for (const q of quotesNotFound(t, cmp.sources)) errs.push(`Quote not found word for word in either statement: "${q}"`);
  }
  return errs;
}

// ---------- FOMC calendar (federalreserve.gov) ----------
// Reads https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm and returns the
// decision day (last day) of every meeting listed, as YYYY-MM-DD.
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MON = (m) => MONTHS.findIndex((x) => x.toLowerCase().startsWith(m.toLowerCase().slice(0, 3))) + 1;

export function parseCalendar(html) {
  const days = new Set();
  const add = (year, monthText, dateText) => {
    const months = monthText.split("/"), dates = String(dateText).match(/\d{1,2}/g);
    if (!dates) return;
    const month = MON(months[months.length - 1].trim()), day = Number(dates[dates.length - 1]);
    if (month && day >= 1 && day <= 31) days.add(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  };
  const chunks = html.split(/(\d{4})\s+FOMC Meetings/);
  for (let i = 1; i < chunks.length; i += 2) {
    const year = Number(chunks[i]), body = chunks[i + 1];
    // The page marks each meeting with fomc-meeting__month and fomc-meeting__date.
    const re = /fomc-meeting__month[^>]*>([\s\S]*?)<\/div>[\s\S]*?fomc-meeting__date[^>]*>([\s\S]*?)<\/div>/g;
    let found = 0;
    for (const m of body.matchAll(re)) { add(year, clean(m[1]), clean(m[2])); found += 1; }
    if (found) continue;
    // Fallback if the layout changes: "Month 26-27" in the text, skipping minutes release dates.
    const text = decode(body.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
    const M = "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
    for (const m of text.matchAll(new RegExp(`(Released\\s+)?\\b((?:${M})(?:/(?:${M}))?)\\s+(\\d{1,2}(?:\\s*-\\s*\\d{1,2})?)`, "g"))) if (!m[1]) add(year, m[2], m[3]);
  }
  return [...days].sort();
}

export async function fetchCalendar() {
  const res = await fetch("https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm", { headers: { "User-Agent": "FedDecoded/1.0 (+https://github.com/ac123000/fed-decoded)" } });
  if (!res.ok) throw new Error(`FOMC calendar ${res.status}`);
  return parseCalendar(await res.text());
}
