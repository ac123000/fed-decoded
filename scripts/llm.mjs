// One small layer over the model APIs, so the agents do not care which one is used.
//   DEEPSEEK_API_KEY set   -> DeepSeek writes (deepseek-v4-pro)
//   QWEN_API_KEY set       -> Qwen reviews (another family from the writer; Alibaba Cloud Model Studio, Singapore)
//   GEMINI_API_KEY set     -> Google Gemini (free tier works; calls are paced and retried)
//   ANTHROPIC_API_KEY set  -> Claude
// Each model id says which API it goes to: deepseek-*, qwen*, gemini-*, claude-*.
//   FED_MOCK set           -> offline stand-in for tests
// WRITER_MODEL / REVIEWER_MODEL override the automatic choice.

const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";
const OPENAI_STYLE = {
  gemini: { name: "Gemini", base: GEMINI, key: "GEMINI_API_KEY", gapMs: () => Number(process.env.GEMINI_MIN_GAP_MS || 6000) }, // free tier: stay under the per-minute limit
  deepseek: { name: "DeepSeek", base: "https://api.deepseek.com", key: "DEEPSEEK_API_KEY", gapMs: () => 0, noJsonMode: true, timeoutMs: 900000 }, // thinking on a long context can take several minutes
  // QWEN_BASE_URL can point at a workspace endpoint (https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1).
  qwen: { name: "Qwen", base: process.env.QWEN_BASE_URL || "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", key: "QWEN_API_KEY", gapMs: () => 0, noJsonMode: true },
};
const apiFor = (model) => (process.env.FED_MOCK ? "mock" : /^deepseek/.test(model) ? "deepseek" : /^qwen/.test(model) ? "qwen" : /^claude/.test(model) ? "anthropic" : "gemini");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class QuotaError extends Error {}

export const provider = () => (process.env.FED_MOCK ? "mock" : process.env.DEEPSEEK_API_KEY ? "deepseek" : process.env.QWEN_API_KEY ? "qwen" : process.env.GEMINI_API_KEY ? "gemini" : process.env.ANTHROPIC_API_KEY ? "anthropic" : null);

// ---------- choosing models ----------
const ver = (id) => (id.match(/(\d+)\.(\d+)/) || [0, 0, 0]).slice(1).map(Number);
const newestFirst = (a, b) => { const [x1, y1] = ver(a), [x2, y2] = ver(b); return x2 - x1 || y2 - y1; };

async function geminiModels() {
  const res = await fetch(`${GEMINI}/models`, { headers: { authorization: `Bearer ${process.env.GEMINI_API_KEY}` } });
  if (!res.ok) throw new Error(`Gemini model list ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const ids = (await res.json()).data.map((m) => String(m.id).replace(/^models\//, ""))
    .filter((id) => /^gemini-\d+(\.\d+)?-(pro|flash)/.test(id) && !/image|tts|audio|live|embedding|exp/.test(id));
  return {
    pro: ids.filter((id) => /-pro/.test(id)).sort(newestFirst),
    flash: ids.filter((id) => /-flash(-preview.*)?$/.test(id) && !/lite/.test(id)).sort(newestFirst),
    lite: ids.filter((id) => /flash-lite/.test(id)).sort(newestFirst),
  };
}

export async function pickModels() {
  const p = provider();
  if (!p) throw new Error("Set DEEPSEEK_API_KEY, QWEN_API_KEY, GEMINI_API_KEY or ANTHROPIC_API_KEY.");
  if (p === "mock") return { writer: ["mock-writer"], reviewer: ["mock-reviewer"] };
  const env = (v) => (v ? [v] : []);
  const g = process.env.GEMINI_API_KEY ? await geminiModels() : { pro: [], flash: [], lite: [] };
  const claude = (m) => (process.env.ANTHROPIC_API_KEY ? [m] : []);
  // Writer: DeepSeek when its key is set, else Gemini Flash, else Claude.
  const writer = [...env(process.env.WRITER_MODEL),
    ...(process.env.DEEPSEEK_API_KEY ? ["deepseek-v4-pro"] : []), ...g.flash, ...g.lite, ...claude("claude-sonnet-5-5")];
  // Reviewer: a different family from the writer where possible, so it does not grade its own kind of writing.
  const qwen = process.env.QWEN_API_KEY ? ["qwen4-max", "qwen3.8-max", "qwen3-max"] : []; // newest first; a missing one is skipped
  const reviewer = [...env(process.env.REVIEWER_MODEL), ...qwen, ...g.pro, ...claude("claude-opus-5-5"), ...g.flash, ...g.lite,
    ...(process.env.DEEPSEEK_API_KEY && !g.pro.length && !process.env.ANTHROPIC_API_KEY ? ["deepseek-v4-pro"] : [])];
  const uniq = (l) => [...new Set(l)];
  return { writer: uniq(writer), reviewer: uniq(reviewer) };
}

// ---------- one call ----------
// convo: [{role:"user",text} | {role:"assistant",text,calls:[{id,name,input,raw}]} | {role:"tool",results:[{id,name,content,error}]}]
// tools: [{name, description, parameters}]
// returns {text, calls:[{id,name,input,raw}]}
const working = new Map(); // first model in each list that answered
export async function llm({ model, system, convo, tools, json = false, role = "writer", serverTools }) {
  const list = Array.isArray(model) ? model : [model];
  const key = list.join("|");
  const order = working.has(key) ? [working.get(key), ...list.filter((m) => m !== working.get(key))] : list;
  let last;
  for (const m of order) {
    try {
      const out = await callOnce(m, { system, convo, tools, json, role, serverTools });
      working.set(key, m);
      out.model = m;
      return out;
    } catch (e) {
      last = e;
      if (!e.tryNext) throw e;
      console.log(`  ${m} unavailable (${e.message.slice(0, 120)}); trying the next model.`);
    }
  }
  if (last?.daily || last?.transient) throw new QuotaError(`No model is available right now (quota or balance used up, or not answering). The Gemini free quota resets at midnight Pacific. Last error: ${last.message.slice(0, 200)}`);
  throw last || new Error("No model available.");
}

async function callOnce(model, args) {
  const api = apiFor(model);
  if (api === "mock") return mock(args);
  if (api === "anthropic") return anthropic(model, args);
  return openaiStyle(OPENAI_STYLE[api], model, args);
}

// ---------- Gemini and DeepSeek (both OpenAI-compatible) ----------
const lastCall = {};
async function openaiStyle(api, model, { system, convo, tools, json, role, serverTools }) {
  if (!process.env[api.key]) { const e = new Error(`${api.key} is not set`); e.tryNext = true; throw e; }
  const messages = [{ role: "system", content: system }];
  for (const m of convo) {
    if (m.role === "user") messages.push({ role: "user", content: m.text });
    else if (m.role === "assistant") messages.push({ role: "assistant", content: m.text || null,
      // DeepSeek's thinking mode needs its reasoning sent back on every later request that has tools.
      ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
      ...(m.calls?.length ? { tool_calls: m.calls.map((c) => c.raw) } : {}) });
    else for (const r of m.results) messages.push({ role: "tool", tool_call_id: r.id, name: r.name, content: r.content });
  }
  const body = { model, messages, max_tokens: api.name === "DeepSeek" ? 32000 : 8192 }; // DeepSeek thinking counts toward output
  if (serverTools) body.tools = serverTools; // provider-run tools such as DeepSeek's web search
  else if (tools) body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, ...(Object.keys(t.parameters.properties || {}).length ? { parameters: t.parameters } : {}) } }));
  // DeepSeek thinking: off for the writer and the web brief (speed), on for the reviewer (catches more errors).
  // Override per role with WRITER_THINKING / REVIEWER_THINKING = on or off.
  if (api.name === "DeepSeek") {
    const set = process.env[`${role.toUpperCase()}_THINKING`];
    const on = set ? set === "on" : role === "reviewer";
    body.thinking = { type: on ? "enabled" : "disabled" };
  }
  if (json && !api.noJsonMode) body.response_format = { type: "json_object" }; // Qwen reasoning models reject it; the prompt asks for JSON anyway

  const gap = api.gapMs();
  for (let attempt = 1; ; attempt += 1) {
    const wait = (lastCall[api.name] || 0) + gap - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall[api.name] = Date.now();
    let res, resText;
    try {
      // Reading the body is inside the timeout too: DeepSeek sends headers early, then thinks for minutes before the body ends.
      res = await fetch(`${api.base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env[api.key]}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(api.timeoutMs || 180000),
      });
      resText = await res.text();
    } catch (e) {
      // Timeouts and dropped connections are temporary: retry, then give up on this model.
      if (attempt < 3) { await sleep(10000 * attempt); continue; }
      const err = new Error(`${api.name} did not answer (${e.name}: ${e.message})`);
      err.tryNext = true; err.transient = true;
      throw err;
    }
    if (res.ok) {
      let msg = {};
      try { msg = JSON.parse(resText.trim()).choices?.[0]?.message || {}; }
      catch { if (attempt < 3) { await sleep(5000); continue; } throw Object.assign(new Error(`${api.name} sent an unreadable reply`), { tryNext: true, transient: true }); }
      const calls = (msg.tool_calls || []).map((tc, i) => {
        let input = {};
        try { input = JSON.parse(tc.function.arguments || "{}"); } catch { /* leave empty; the hard checks will say so */ }
        const raw = { ...tc, id: tc.id || `call_${Date.now()}_${i}` };
        return { id: raw.id, name: tc.function.name, input, raw };
      });
      const sources = (msg.server_tool_calls || []).flatMap((step) => (step.calls || []).flatMap((c) => c.sources || []))
        .map((x) => ({ title: x.title, url: x.url, site: x.site_name, published: x.published_at }));
      return { text: msg.content || "", calls, reasoning: msg.reasoning_content || "", sources };
    }
    const errText = resText;
    const err = new Error(`${api.name} ${res.status}: ${errText.slice(0, 400)}`);
    if (res.status === 402 || /Arrearage|insufficient.?(balance|quota)|free.?quota.*(exhausted|used up)/i.test(errText)) { err.tryNext = true; err.daily = true; throw err; } // balance or free quota used up
    if (res.status === 400 && /model.{0,40}(not.?exist|not.?found|not.?supported)|model_not_found/i.test(errText)) { err.tryNext = true; throw err; } // that model name is not offered here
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
      ? { approved: true, scores: { accuracy: 5, policy_reading: 5, overreach: 5, quotes: 5, context: 4, clarity: 4 }, observations: ["Checked every quote.", "Checked the stance score."], issues: [] }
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
    cards.push({ n: p.n, headline: `${p.section} ${p.status}`, what_it_means: `Now reads "${q}".`, why_it_matters: "Test note." });
  }
  const n = sent.filter((c) => c.name === "submit_draft").length;
  const c = { id: id(), name: "submit_draft", input: { summary: n ? "The Fed changed its statement (test)." : "Test.", stance_score: 0, cards } };
  return { text: "", calls: [{ ...c, raw: c }] };
}
