// Ported from the FedLens source: src/lib/fomc-core.js and src/lib/diff.js
const FL = (() => {
function labelParagraph(text) {
  const t = (text || "").toLowerCase();
  if (/approved the following statement/.test(t)) return "Vote";
  if (/^voting against/.test(t)) return "Dissent";
  if (/^voting for/.test(t)) return "Vote";
  if (/^the committee seeks to achieve/.test(t)) return "Goals and risks";
  if (/^in assessing the appropriate stance/.test(t)) return "Forward guidance";
  if (/target range for the federal funds rate/.test(t)) return "Policy decision";
  if (/balance sheet|securities holdings|ample reserves|reserve balances/.test(t)) return "Balance sheet";
  if (/inflation/.test(t) && /economic activity|labor market|job gains|unemployment|employment/.test(t)) return "Economy and inflation";
  if (/economic activity|labor market|job gains|unemployment|employment/.test(t)) return "Economy";
  if (/inflation/.test(t)) return "Inflation";
  if (/assess|determine the|monitor|extent and timing|will continue to/.test(t)) return "Forward guidance";
  return "Statement";
}
const DASH = String.raw`[\u2010-\u2015\u2212-]`;
const RATE = String.raw`(\d+${DASH}\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)`;
function parseRate(value) {
  const raw = String(value || "").trim();
  const mixed = raw.match(new RegExp(`^(\\d+)\\s*${DASH}\\s*(\\d+)\\/(\\d+)$`));
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const frac = raw.match(/^(\d+)\/(\d+)$/);
  if (frac) return Number(frac[1]) / Number(frac[2]);
  const num = Number.parseFloat(raw);
  return Number.isFinite(num) ? num : null;
}
const pct = (n) => n.toFixed(2);
function tallyNames(texts) {
  const para = (texts || []).find((t) => /voting for the monetary policy action/i.test(t));
  if (!para) return "";
  const [forPart, againstPart = ""] = para.split(/voting against/i);
  const names = (part) => part.replace(/^.*?\b(were|was)\b/i, "").replace(/,?\s*who\b[^;]*/gi, "")
    .split(/;|,|\band\b/).map((s) => s.replace(/\.$/, "").trim())
    .filter((n) => /^[A-Z][\w.'-]*(\s+[A-Z][\w.'-]*){1,3}$/.test(n) && !/^(Chair|Vice Chair)$/.test(n));
  const f = names(forPart).length;
  if (!f) return "";
  return `${f} – ${names(againstPart).length}`;
}
function extractFacts(texts) {
  const decisionText = texts.find((t) => /target range for the federal funds rate/i.test(t) && /decided/i.test(t)) || "";
  const voteLine = texts.find((t) => /approved the following statement/i.test(t)) || "";
  let decision_label = "Rate decision", rate_range = "";
  const hold = decisionText.match(new RegExp(`maintain the target range[^.]*?at ${RATE} to ${RATE} percent`, "i"));
  const move = decisionText.match(new RegExp(`(raise|raised|lower|lowered|increase|reduce|cut)[^.]*?by (\\d+(?:-\\d+\\/\\d+)?|\\d+\\/\\d+)(?: percentage point| basis point)[a-z]* to ${RATE} to ${RATE} percent`, "i"));
  if (hold) {
    const lo = parseRate(hold[1]), hi = parseRate(hold[2]);
    decision_label = "Held rates steady";
    if (lo !== null && hi !== null) rate_range = `${pct(lo)}% – ${pct(hi)}%`;
  } else if (move) {
    const up = /raise|increase/.test(move[1].toLowerCase());
    const amount = parseRate(move[2]), lo = parseRate(move[3]), hi = parseRate(move[4]);
    const bp = amount !== null ? Math.round(amount * 100) : null;
    const sz = bp === 25 ? "a quarter point" : bp === 50 ? "half a point" : bp === 75 ? "three quarters of a point" : bp ? `${amount} point` : "";
    decision_label = sz ? `${up ? "Raised" : "Cut"} ${sz}` : up ? "Raised rates" : "Cut rates";
    if (lo !== null && hi !== null) rate_range = `${pct(lo)}% – ${pct(hi)}%`;
  }
  const vm = voteLine.match(new RegExp(`by a (\\d+)\\s*${DASH}\\s*(\\d+)\\s+vote`, "i"));
  const vote = vm ? `${vm[1]} – ${vm[2]}` : tallyNames(texts);
  const vote_detail = texts.find((t) => /^voting against/i.test(t)) || (texts.find((t) => /voting against/i.test(t)) || "").replace(/^.*?(Voting against)/i, "$1");
  return { decision_label, rate_range, vote, vote_detail };
}
function wordSet(text) {
  return new Set((text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2));
}
function similarity(a, b) {
  const A = wordSet(a), B = wordSet(b);
  if (!A.size || !B.size) return 0;
  let s = 0; A.forEach((w) => { if (B.has(w)) s += 1; });
  return (2 * s) / (A.size + B.size);
}
function alignParagraphs(prevParas, nextParas) {
  const used = new Set(), pairs = [];
  nextParas.forEach((np) => {
    let best = -1, bestScore = 0;
    prevParas.forEach((pp, pi) => {
      if (used.has(pi)) return;
      const score = similarity(pp.text, np.text) + (pp.label === np.label ? 0.28 : 0);
      if (score > bestScore) { bestScore = score; best = pi; }
    });
    if (best >= 0 && bestScore >= 0.55) { used.add(best); pairs.push({ nextIndex: pairs.length, prevIndex: best }); }
    else pairs.push({ nextIndex: pairs.length, prevIndex: -1 });
  });
  const placed = new Set(), out = [];
  let lastPrev = -1;
  pairs.forEach((pair) => {
    if (pair.prevIndex >= 0) {
      for (let k = lastPrev + 1; k < pair.prevIndex; k += 1) {
        if (!used.has(k) && !placed.has(k)) { placed.add(k); out.push({ section: prevParas[k].label, status: "removed", from_text: prevParas[k].text, to_text: "" }); }
      }
      const moved = pair.prevIndex < lastPrev;
      lastPrev = Math.max(lastPrev, pair.prevIndex);
      const pp = prevParas[pair.prevIndex], np = nextParas[pair.nextIndex];
      const same = pp.text.trim() === np.text.trim();
      out.push({ section: np.label, status: same ? (moved ? "moved" : "unchanged") : "changed", from_text: pp.text, to_text: np.text });
    } else {
      out.push({ section: nextParas[pair.nextIndex].label, status: "added", from_text: "", to_text: nextParas[pair.nextIndex].text });
    }
  });
  for (let k = lastPrev + 1; k < prevParas.length; k += 1) {
    if (!used.has(k) && !placed.has(k)) { placed.add(k); out.push({ section: prevParas[k].label, status: "removed", from_text: prevParas[k].text, to_text: "" }); }
  }
  return out.map((p, i) => ({ n: String(i + 1), ...p }));
}
function splitWords(text) { return (text || "").split(/\s+/).filter(Boolean); }
function diffWords(aText, bText) {
  const a = splitWords(aText), b = splitWords(bText), n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1)
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ t: a[i], k: "same" }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: a[i], k: "del" }); i += 1; }
    else { out.push({ t: b[j], k: "ins" }); j += 1; }
  }
  while (i < n) out.push({ t: a[i], k: "del" }), (i += 1);
  while (j < m) out.push({ t: b[j], k: "ins" }), (j += 1);
  return out;
}
function findTerms(text, terms) {
  if (!text || !terms?.length) return [{ text: text || "" }];
  const lower = text.toLowerCase(), entries = [];
  terms.forEach((term) => (term.aliases || []).forEach((alias) => entries.push({ phrase: alias.toLowerCase(), term })));
  entries.sort((a, b) => b.phrase.length - a.phrase.length);
  const seen = new Set(), matches = [];
  entries.forEach((e) => {
    if (seen.has(e.term.id)) return;
    const idx = lower.indexOf(e.phrase);
    if (idx === -1) return;
    const before = idx === 0 ? " " : lower[idx - 1], after = lower[idx + e.phrase.length] ?? " ";
    if (/[a-z0-9]/.test(before) || /[a-z0-9]/.test(after)) return;
    seen.add(e.term.id); matches.push({ start: idx, end: idx + e.phrase.length, term: e.term });
  });
  matches.sort((a, b) => a.start - b.start);
  const segs = []; let c = 0;
  matches.forEach((m) => { if (m.start < c) return; if (m.start > c) segs.push({ text: text.slice(c, m.start) }); segs.push({ text: text.slice(m.start, m.end), term: m.term }); c = m.end; });
  if (c < text.length) segs.push({ text: text.slice(c) });
  return segs;
}
return { labelParagraph, extractFacts, alignParagraphs, diffWords, findTerms };
})();
if (typeof module !== "undefined") module.exports = FL;
