// One small layer over the model APIs, so the agents do not care which one is used.
//   GEMINI_API_KEY set     -> Google Gemini (free tier works; calls are paced and retried)
//   ANTHROPIC_API_KEY set  -> Claude
//   FED_MOCK set           -> offline stand-in for tests
// WRITER_MODEL / REVIEWER_MODEL override the automatic choice.

const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class QuotaError extends Error {}

export const provider = () => (process.env.FED_MOCK ? "mock" : process.env.GEMINI_API_KEY ? "gemini" : process.env.ANTHROPIC_API_KEY ? "anthropic" : null);

// ---------- choosing models ----------
const ver = (id) => (id.match(/(\d+)\.(\d+)/) || [0, 0, 0]).slice(1).map(Number);
const newestFirst = (a, b) => { const [x1, y1] = ver(a), [x2, y2] = ver(b); return x2 - x1 || y2 - y1; };

export async function pickModels() {
  const p = provider();
  if (!p) throw new Error("Set GEMINI_API_KEY or ANTHROPIC_API_KEY.");
  if (p === "mock") return { writer: ["mock-writer"], reviewer: ["mock-reviewer"] };
  if (p === "anthropic") return {
    writer: [process.env.WRITER_MODEL || "claude-sonnet-5-5"],
    reviewer: [process.env.REVIEWER_MODEL || "claude-opus-5-5"],
  };
  const res = await fetch(`${GEMINI}/models`, { headers: { authorization: `Bearer ${process.env.GEMINI_API_KEY}` } });
  if (!res.ok) throw new Error(`Gemini model list ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const ids = (await res.json()).data.map((m) => String(m.id).replace(/^models\//, ""))
    .filter((id) => /^gemini-\d+(\.\d+)?-(pro|flash)/.test(id) && !/image|tts|audio|live|embedding|exp/.test(id));
  const pro = ids.filter((id) => /-pro/.test(id)).sort(newestFirst);
  const flash = ids.filter((id) => /-flash(-preview.*)?$/.test(id) && !/lite/.test(id)).sort(newestFirst);
  const lite = ids.filter((id) => /flash-lite/.test(id)).sort(newestFirst);
  const env = (v) => (v ? [v] : []);
  return {
    writer: [...env(process.env.WRITER_MODEL), ...flash, ...lite],
    reviewer: [...env(process.env.REVIEWER_MODEL), ...pro, ...flash, ...lite],
  };
}

// ---------- one call ----------
// convo: [{role:"user",text} | {role:"assistant",text,calls:[{id,name,input,raw}]} | {role:"tool",results:[{id,name,content,error}]}]
// tools: [{name, description, parameters}]
// returns {text, calls:[{id,name,input,raw}]}
const working = new Map(); // first model in each list that answered
export async function llm({ model, system, convo, tools, json = false }) {
  const list = Array.isArray(model) ? model : [model];
  const key = list.join("|");
  const order = working.has(key) ? [working.get(key), ...list.filter((m) => m !== working.get(key))] : list;
  let last;
  for (const m of order) {
    try {
      const out = await callOnce(m, { system, convo, tools, json });
      working.set(key, m);
      out.model = m;
      return out;
    } catch (e) {
      last = e;
      if (!e.tryNext) throw e;
      console.log(`  ${m} unavailable (${e.message.slice(0, 120)}); trying the next model.`);
    }
  }
  if (last?.daily || last?.transient) throw new QuotaError(`No Gemini model is available right now (free quota used up or not answering). The quota resets at midnight Pacific. Last error: ${last.message.slice(0, 200)}`);
  throw last || new Error("No model available.");
}

async function callOnce(model, args) {
  const p = provider();
  if (p === "mock") return mock(args);
  return p === "gemini" ? gemini(model, args) : anthropic(model, args);
}

// ---------- Gemini (OpenAI-compatible endpoint) ----------
let lastCall = 0;
async function gemini(model, { system, convo, tools, json }) {
  const messages = [{ role: "system", content: system }];
  for (const m of convo) {
    if (m.role === "user") messages.push({ role: "user", content: m.text });
    else if (m.role === "assistant") messages.push({ role: "assistant", content: m.text || null, ...(m.calls?.length ? { tool_calls: m.calls.map((c) => c.raw) } : {}) });
    else for (const r of m.results) messages.push({ role: "tool", tool_call_id: r.id, name: r.name, content: r.content });
  }
  const body = { model, messages, max_tokens: 8192 };
  if (tools) body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, ...(Object.keys(t.parameters.properties || {}).length ? { parameters: t.parameters } : {}) } }));
  if (json) body.response_format = { type: "json_object" };

  const gap = Number(process.env.GEMINI_MIN_GAP_MS || 6000); // free tier: stay under the per-minute limit
  for (let attempt = 1; ; attempt += 1) {
    const wait = lastCall + gap - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    let res;
    try {
      res = await fetch(`${GEMINI}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.GEMINI_API_KEY}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180000),
      });
    } catch (e) {
      // Timeouts and dropped connections are temporary: retry, then give up on this model.
      if (attempt < 3) { await sleep(10000 * attempt); continue; }
      const err = new Error(`Gemini did not answer (${e.name}: ${e.message})`);
      err.tryNext = true; err.transient = true;
      throw err;
    }
    if (res.ok) {
      const msg = (await res.json()).choices?.[0]?.message || {};
      const calls = (msg.tool_calls || []).map((tc, i) => {
        let input = {};
        try { input = JSON.parse(tc.function.arguments || "{}"); } catch { /* leave empty; the hard checks will say so */ }
        const raw = { ...tc, id: tc.id || `call_${Date.now()}_${i}` };
        return { id: raw.id, name: tc.function.name, input, raw };
      });
      return { text: msg.content || "", calls };
    }
    const errText = await res.text();
    const err = new Error(`Gemini ${res.status}: ${errText.slice(0, 400)}`);
    if (res.status === 404 || res.status === 403 || (res.status === 429 && /limit:\s*0\b/.test(errText))) { err.tryNext = true; throw err; }
    if (res.status === 429 && /per ?day|PerDay|RPD|exceeded your current quota/i.test(errText)) { err.tryNext = true; err.daily = true; throw err; } // this model is out of quota; try the next one
    if ((res.status === 429 || res.status >= 500) && attempt < 7) {
      const hinted = Number((errText.match(/retry(?:Delay)?["\s:]+"?(\d+)/i) || [])[1]);
      await sleep(Math.min(90, hinted || 15 * attempt) * 1000);
      continue;
    }
    throw err;
  }
}

// ---------- Claude ----------
async function anthropic(model, { system, convo, tools, json }) {
  const messages = [];
  for (const m of convo) {
    if (m.role === "user") messages.push({ role: "user", content: m.text });
    else if (m.role === "assistant") messages.push({ role: "assistant", content: [...(m.text ? [{ type: "text", text: m.text }] : []), ...(m.calls || []).map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input }))] });
    else messages.push({ role: "user", content: m.results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content, ...(r.error ? { is_error: true } : {}) })) });
  }
  const body = { model, system: json ? `${system}\n\nAnswer with the JSON object only.` : system, messages, max_tokens: 8000 };
  if (tools) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const out = await res.json();
      return {
        text: out.content.filter((c) => c.type === "text").map((c) => c.text).join(""),
        calls: out.content.filter((c) => c.type === "tool_use").map((c) => ({ id: c.id, name: c.name, input: c.input, raw: c })),
      };
    }
    const errText = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(5000 * attempt); continue; }
    const err = new Error(`Claude ${res.status}: ${errText.slice(0, 400)}`);
    if (res.status === 404) err.tryNext = true;
    throw err;
  }
}

// ---------- offline stand-in ----------
let mockReviews = 0;
function mock({ system, convo, json }) {
  if (json) {
    mockReviews += 1;
    const ok = process.env.FED_MOCK !== "reject" && mockReviews % 2 === 0; // send back the first draft, approve the second
    return { text: JSON.stringify(ok
      ? { approved: true, scores: { accuracy: 5, policy_reading: 5, overreach: 5, quotes: 5, context: 4, clarity: 4 }, observations: ["Checked every quote.", "Checked the labels."], issues: [] }
      : { approved: false, scores: { accuracy: 4, policy_reading: 3, overreach: 4, quotes: 5, context: 4, clarity: 4 }, observations: ["Checked every quote.", "Policy label too strong."], issues: [{ where: "summary", problem: "Too vague.", fix: "Name the decision." }] }), calls: [] };
  }
  const id = () => "t" + Math.random().toString(36).slice(2, 8);
  const sent = convo.filter((m) => m.role === "assistant").flatMap((m) => m.calls || []);
  if (!sent.some((c) => c.name === "get_comparison")) { const c = { id: id(), name: "get_comparison", input: {} }; return { text: "", calls: [{ ...c, raw: c }] }; }
  const cmpText = convo.filter((m) => m.role === "tool").flatMap((m) => m.results).find((r) => r.name === "get_comparison").content;
  const cmp = JSON.parse(cmpText);
  const cards = [];
  for (const p of cmp.paragraphs) if (p.status !== "unchanged") {
    const q = (p.current || p.previous).split(/[.:]/)[0];
    cards.push({ n: p.n, headline: `${p.section} ${p.status}`, what_changed: `Now reads "${q}".`, plain_meaning: "Test note.", why_it_matters: "Test note.", tone: "neutral", confidence: "medium" });
  }
  const n = sent.filter((c) => c.name === "submit_draft").length;
  const c = { id: id(), name: "submit_draft", input: { summary: n ? "The Fed changed its statement (test)." : "Test.", stance_score: 0, cards } };
  return { text: "", calls: [{ ...c, raw: c }] };
}
