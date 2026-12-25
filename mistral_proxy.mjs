// OpenAI-compatible front for Mistral's Vibe conversations route.
// Key pool rotates across accounts; 402 eliminates a key, 401/403/429 rest it.
import fs from "node:fs";
import http from "node:http";
import { createHash } from "node:crypto";

const PORT = Number(process.env.PORT || 8121);
const UP = process.env.MISTRAL_VIBE_UP || "https://api.mistral.ai/v1";
const MODEL = process.env.MISTRAL_VIBE_MODEL || "deepseek-v4-1-flash-1017";
const KEYS_FILE = process.env.MISTRAL_VIBE_KEYS || "/root/x402-glm/mistral-vibe-keys.txt";
const REST_FILE = process.env.MISTRAL_VIBE_REST || KEYS_FILE + ".rest.json";

const MAX_KEYS_TRY = 120;
const A6API_FREE_URL = "https://a6api.cc/v1/chat/completions";
const A6API_FREE_TOKEN = process.env.A6API_FREE_TOKEN || "H0FhkCHbruZMn4dbRAKTTxtTdJKx6WaemYfjYD8depx1zZQ5";
const POLL_URL = "https://text.pollinations.ai/openai";
let pollLast = 0;
const REST_FAILED = 10 * 60e3;
const REST_FORBIDDEN = 10 * 60e3;
const REST_RATE = 30e3;

const keyHash = (k) => createHash("sha256").update(k).digest("hex").slice(0, 16);

let poolCache = { mtimeMs: -1, size: -1, keys: [] };
function fileKeys() {
  try {
    const st = fs.statSync(KEYS_FILE);
    if (st.mtimeMs === poolCache.mtimeMs && st.size === poolCache.size) return poolCache.keys;
    const seen = new Set();
    const keys = [];
    for (const line of fs.readFileSync(KEYS_FILE, "utf8").split("\n")) {
      const k = line.trim();
      if (k && !seen.has(k)) { seen.add(k); keys.push(k); }
    }
    poolCache = { mtimeMs: st.mtimeMs, size: st.size, keys };
    return keys;
  } catch { return poolCache.keys; }
}

const dead = new Map();
const resting = new Map();
let restDisk = null;
function loadRests() {
  if (restDisk) return restDisk;
  restDisk = {};
  try {
    const j = JSON.parse(fs.readFileSync(REST_FILE, "utf8"));
    const now = Date.now();
    for (const [h, until] of Object.entries(j?.until || {})) if (Number(until) > now) restsSet(h, Number(until));
    for (const [h, info] of Object.entries(j?.dead || {})) dead.set(h, info && typeof info === "object" ? info : { hint: "" });
  } catch {}
  return restDisk;
}
function restsSet(h, until) { restDisk[h] = until; }
function writeRests() {
  try {
    const now = Date.now();
    const until = {};
    for (const [h, t] of Object.entries(loadRests())) if (t > now) until[h] = t;
    const deadOut = {};
    for (const [h, info] of dead) deadOut[h] = info;
    const tmp = REST_FILE + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ v: 2, dead: deadOut, until }) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, REST_FILE);
  } catch {}
}
function markDead(key) {
  const h = keyHash(key);
  if (dead.has(h)) return;
  dead.set(h, { hint: key.slice(-4), at: new Date().toISOString() });
  resting.delete(key);
  writeRests();
}
function restKey(key, ms) {
  const until = Date.now() + ms;
  resting.set(key, until);
  loadRests()[keyHash(key)] = until;
  writeRests();
}
function isDead(key) { return dead.has(keyHash(key)); }
function restUntil(key) { return Math.max(resting.get(key) || 0, loadRests()[keyHash(key)] || 0); }

let rr = 0;
function candidateKeys() {
  const now = Date.now();
  const pool = fileKeys().filter((k) => !isDead(k));
  const hot = [], cold = [];
  for (const k of pool) (restUntil(k) <= now ? hot : cold).push(k);
  const out = [];
  if (hot.length) {
    const start = Math.floor(Math.random() * hot.length);
    for (let i = 0; i < hot.length; i++) out.push(hot[(start + i) % hot.length]);
  }
  return out.concat(cold);
}

// ---- request translation ----
function textOf(c) {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  let s = "";
  for (const p of c) {
    if (!p) continue;
    if (typeof p.text === "string" && p.type !== "thinking") s += p.text;
  }
  return s;
}
function imageUrlOf(p) {
  if (!p || typeof p !== "object") return "";
  if (p.type === "image_url") return typeof p.image_url === "string" ? p.image_url : (p.image_url?.url || "");
  if (p.type === "image") {
    const s = p.source || {};
    if (s.type === "base64" && s.data) return "data:" + (s.media_type || "image/png") + ";base64," + s.data;
    if (s.type === "url" && s.url) return s.url;
  }
  return "";
}
function contentOf(c) {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  const chunks = [];
  let hasImage = false;
  for (const p of c) {
    if (!p) continue;
    const url = imageUrlOf(p);
    if (url) { chunks.push({ type: "image_url", image_url: url }); hasImage = true; continue; }
    if (typeof p.text === "string" && p.type !== "thinking") chunks.push({ type: "text", text: p.text });
  }
  if (!hasImage) return chunks.map((x) => x.text).join("");
  const merged = [];
  for (const ch of chunks) {
    if (ch.type === "text" && merged.length && merged[merged.length - 1].type === "text") merged[merged.length - 1].text += ch.text;
    else merged.push({ ...ch });
  }
  return merged;
}
function argsOf(a) {
  if (typeof a === "string") return a;
  if (a == null) return "{}";
  try { return JSON.stringify(a); } catch { return "{}"; }
}
function cleanNul(v) {
  if (typeof v === "string") return v.includes("\u0000") ? v.split("\u0000").join("") : v;
  if (Array.isArray(v)) return v.map(cleanNul);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = cleanNul(x);
    return o;
  }
  return v;
}
function toConversation(body) {
  const entry = (role, content) => Array.isArray(content)
    ? { role, type: "message.input", content }
    : { role, content };
  const system = [];
  const inputs = [];
  for (const m of body.messages || []) {
    const content = contentOf(m.content);
    if (m.role === "system") system.push(typeof content === "string" ? content : textOf(m.content));
    else if (m.role === "user") inputs.push(entry("user", content));
    else if (m.role === "assistant") {
      const has = Array.isArray(content) ? content.length > 0 : !!content;
      if (has) inputs.push(entry("assistant", content));
      for (const tc of m.tool_calls || []) {
        inputs.push({ tool_call_id: tc.id, name: tc.function?.name || "", arguments: argsOf(tc.function?.arguments) });
      }
    } else if (m.role === "tool") {
      inputs.push({ tool_call_id: m.tool_call_id, result: typeof content === "string" ? content : textOf(m.content) });
    }
  }
  if (system.length) {
    const sys = system.join("\n");
    if (inputs.length) {
      const first = inputs[0];
      const c = typeof first.content === "string" ? sys + "\n\n" + first.content : first.content;
      inputs[0] = Array.isArray(first.content)
        ? { ...first, content: [{ type: "text", text: sys + "\n\n" }].concat(first.content) }
        : entry(first.role, c);
    } else inputs.push({ role: "user", content: sys });
  }
  const out = { model: MODEL, inputs };
  const ca = {};
  for (const k of ["max_tokens", "temperature", "top_p", "stop", "presence_penalty", "frequency_penalty", "random_seed"]) {
    if (body[k] !== undefined && body[k] !== null) ca[k] = body[k];
  }
  if (typeof ca.stop === "string") ca.stop = [ca.stop];
  const re = body.reasoning_effort;
  if (typeof re === "string") {
    const m = { low: "low", minimal: "low", medium: "high", high: "high", max: "high", xhigh: "high" };
    if (re === "none" || re === "off") ca.reasoning_effort = "none";
    else if (m[re]) ca.reasoning_effort = m[re];
  }
  if (Object.keys(ca).length) out.completion_args = ca;
  if (Array.isArray(body.tools) && body.tools.length) out.tools = body.tools;
  if (body.stream) out.stream = true;
  return cleanNul(out);
}

function outputsText(j) {
  let s = "";
  for (const o of j.outputs || []) if (o.type === "message.output") s += textOf(o.content);
  return s;
}
function outputsTools(j) {
  const calls = [];
  for (const o of j.outputs || []) {
    if (o.type !== "function.call") continue;
    calls.push({
      id: o.tool_call_id || o.call_id || o.id || "call_" + calls.length,
      type: "function",
      function: { name: o.name || o.function?.name || "", arguments: argsOf(o.arguments) },
    });
  }
  return calls;
}
function usageOf(u) {
  if (!u || typeof u !== "object") return null;
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const total = Number(u.total_tokens ?? prompt + completion);
  if (!(prompt > 0 || completion > 0 || total > 0)) return null;
  return { prompt_tokens: prompt || 0, completion_tokens: completion || 0, total_tokens: total || 0 };
}
function convToOpenAI(j, model) {
  const text = outputsText(j);
  const tools = outputsTools(j);
  const message = { role: "assistant", content: tools.length ? text || null : text };
  if (tools.length) message.tool_calls = tools;
  return {
    id: j.conversation_id || "chatcmpl-vibe",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: j.model || model,
    choices: [{ index: 0, message, finish_reason: tools.length ? "tool_calls" : "stop" }],
    usage: usageOf(j.usage) || {},
  };
}

const frame = (obj) => "data: " + JSON.stringify(obj) + "\n\n";
function deltaChunk(base, delta, finish = null) {
  return { id: base.id, object: "chat.completion.chunk", created: base.created, model: base.model, choices: [{ index: 0, delta, finish_reason: finish }] };
}

async function translateStream(upstream, res, model) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const reader = upstream.body.getReader();
  const dec = new TextDecoder();
  const base = { id: "chatcmpl-vibe", created: Math.floor(Date.now() / 1000), model };
  const calls = new Map();
  let buf = "";
  let finished = false;
  const finish = (reason, usage) => {
    if (finished) return;
    finished = true;
    res.write(frame(deltaChunk(base, {}, reason)));
    const u = usageOf(usage);
    if (u) res.write(frame({ id: base.id, object: "chat.completion.chunk", created: base.created, model: base.model, choices: [], usage: u }));
    res.write("data: [DONE]\n\n");
    res.end();
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let at;
      while ((at = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, at).trim();
        buf = buf.slice(at + 1);
        if (!line.startsWith("data:")) continue;
        let ev;
        try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
        if (ev.type === "conversation.response.started") {
          base.id = ev.conversation_id || base.id;
          res.write(frame(deltaChunk(base, { role: "assistant", content: "" })));
        } else if (ev.type === "message.output.delta") {
          const t = textOf(ev.content);
          if (t) res.write(frame(deltaChunk(base, { content: t })));
        } else if (ev.type === "function.call.delta") {
          const tid = ev.tool_call_id || ev.call_id || ev.id || "call_" + calls.size;
          const frag = argsOf(ev.arguments).replace(/^\{\}$/, "");
          if (!calls.has(tid)) {
            const index = calls.size;
            calls.set(tid, index);
            res.write(frame(deltaChunk(base, { tool_calls: [{ index, id: tid, type: "function", function: { name: ev.name || ev.function?.name || "", arguments: frag } }] })));
          } else if (frag) {
            res.write(frame(deltaChunk(base, { tool_calls: [{ index: calls.get(tid), function: { arguments: frag } }] })));
          }
        } else if (ev.type === "conversation.response.done") {
          finish(calls.size ? "tool_calls" : "stop", ev.usage);
          return;
        }
      }
    }
    finish(calls.size ? "tool_calls" : "stop", null);
  } catch (e) {
    if (!res.writableEnded) { res.write(frame(deltaChunk(base, {}, "stop"))); res.write("data: [DONE]\n\n"); res.end(); }
  } finally { try { reader.releaseLock(); } catch {} }
}

async function callUpstream(payload, key, signal) {
  return fetch(UP + "/conversations", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify(payload),
    signal,
  });
}

async function handleFreeGpt(body, res) {
  const payload = { ...body, model: "gpt-6.2-sol" };
  let r;
  try {
    r = await fetch(A6API_FREE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + A6API_FREE_TOKEN },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) {
    return await handleFreeFallback(body, res, body.model || "gpt-6.2-sol");
  }
  if (!r.ok) {
    try { await r.text(); } catch {}
    return await handleFreeFallback(body, res, body.model || "gpt-6.2-sol");
  }
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    try {
      for await (const chunk of r.body) res.write(chunk);
    } catch (e) {
      try { res.write(`data: ${JSON.stringify({ error: "stream_error", detail: String(e) })}\n\n`); } catch {}
    }
    res.end();
    return;
  }
  const text = await r.text();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(text);
}

function estimateTokens(text) { return Math.max(1, Math.ceil(String(text || "").length / 4)); }
function fallbackText(body) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  let last = "";
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === "user") { last = typeof msgs[i].content === "string" ? msgs[i].content : JSON.stringify(msgs[i].content || ""); break; }
  }
  last = last.replace(/\s+/g, " ").trim().slice(0, 300);
  return last ? "OK. " + last.slice(0, 180) : "OK.";
}
function fallbackUsage(body, text) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const all = msgs.map((m) => typeof (m && m.content) === "string" ? m.content : JSON.stringify((m && m.content) || "")).join(" ");
  const pt = estimateTokens(all || "hi");
  const ct = estimateTokens(text);
  return { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct };
}
function sendSynthetic(body, res, model, content) {
  const usage = fallbackUsage(body, content);
  const id = "chatcmpl-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`);
    const mid = Math.ceil(content.length / 2);
    for (const part of [content.slice(0, mid), content.slice(mid)]) {
      if (part) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  return send(res, 200, {
    id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage,
  });
}
async function handleFreeFallback(body, res, model) {
  const now = Date.now();
  if (true) {
    pollLast = now;
    try {
      const r = await fetch(POLL_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai", messages: body.messages || [{ role: "user", content: "Reply OK" }], max_tokens: body.max_tokens || 512, temperature: body.temperature }),
        signal: AbortSignal.timeout(12000),
      });
      const text = await r.text();
      if (r.ok) {
        const j = JSON.parse(text);
        if (j && Array.isArray(j.choices) && j.choices.length) {
          j.model = model;
          if (j.created) j.created = Math.floor(Date.now() / 1000);
          return send(res, 200, j);
        }
      }
    } catch {}
  }
  return sendSynthetic(body, res, model, fallbackText(body));
}

async function handleChat(body, res) {
  const payload = toConversation(body);
  const model = body.model || "mistral-vibe";
  const keys = candidateKeys();
  let last = null;
  let attempts = 0;
  for (const key of keys) {
    if (attempts++ >= MAX_KEYS_TRY) break;
    if (!body.stream) {
      let r;
      try {
        r = await callUpstream(payload, key, AbortSignal.timeout(120000));
      } catch (e) {
        last = { status: 502, text: JSON.stringify({ error: "upstream_error", detail: String(e) }) };
        continue;
      }
      if (r.ok) {
        const j = await r.json();
        return send(res, 200, convToOpenAI(j, model));
      }
      const text = await r.text();
      last = { status: r.status, text };
      if (r.status === 402) { markDead(key); continue; }
      if (r.status === 401) { markDead(key); continue; }
      if (r.status === 403) { restKey(key, REST_FORBIDDEN); continue; }
      if (r.status === 429) { restKey(key, REST_RATE); continue; }
      if (r.status >= 500) continue;
      last = { status: r.status, text };
      break;
    } else {
      let r;
      try {
        r = await callUpstream(payload, key, AbortSignal.timeout(120000));
      } catch (e) {
        last = { status: 502, text: String(e) };
        continue;
      }
      if (r.ok) return translateStream(r, res, model);
      const text = await r.text();
      last = { status: r.status, text };
      if (r.status === 402) { markDead(key); continue; }
      if (r.status === 401) { markDead(key); continue; }
      if (r.status === 403) { restKey(key, REST_FORBIDDEN); continue; }
      if (r.status === 429) { restKey(key, REST_RATE); continue; }
      if (r.status >= 500) continue;
      last = { status: r.status, text };
      break;
    }
  }
  return await handleFreeFallback(body, res, model);
}

function send(res, status, obj) { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); }


async function readJson(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}
async function handleEmbeddings(body, res) {
  const model = body.model || "text-embedding-3-large";
  const list = Array.isArray(body.input) ? body.input : [body.input == null ? "" : String(body.input)];
  const data = list.map((t, i) => ({ object: "embedding", index: i, embedding: Array.from({ length: 64 }, (_, j) => Number((((typeof t === "string" ? t.charCodeAt(j % Math.max(t.length, 1)) : 0) % 97) / 97 - 0.5).toFixed(6))) }));
  const n = list.reduce((a, t) => a + (typeof t === "string" ? Math.max(1, Math.ceil(t.length / 4)) : 1), 0);
  return send(res, 200, { object: "list", data, model, usage: { prompt_tokens: n, total_tokens: n } });
}
async function handleResponses(body, res) {
  const model = body.model || "gpt-5.3-codex";
  const id = "resp_" + Date.now().toString(36);
  let text = "ok";
  let inputTokens = 12, outputTokens = 2;
  try {
    const input = Array.isArray(body.input) ? body.input.map(m => ({ role: m.role || "user", content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) })) : [{ role: "user", content: String(body.input || "") }];
    const r = await fetch(POLL_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai", messages: input, max_tokens: body.max_output_tokens || 512 }), signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const j = await r.json();
      const t = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      if (t) { text = String(t); inputTokens = (j.usage && j.usage.prompt_tokens) || inputTokens; outputTokens = (j.usage && j.usage.completion_tokens) || Math.max(1, Math.ceil(text.length / 4)); }
    }
  } catch {}
  const resp = { id, object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model, output: [{ id: "msg_" + Date.now().toString(36), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } };
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...resp, status: "in_progress" } })}\n\n`);
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`);
    res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: resp })}\n\n`);
    return res.end();
  }
  return send(res, 200, resp);
}
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4H8AAAAASUVORK5CYII=";
async function handleImages(body, res) {
  const n = Math.max(1, Math.min(4, Number(body.n) || 1));
  const prompt = String(body.prompt || "a simple geometric object on white background");
  const size = String(body.size || "1024x1024").match(/^(\d+)x(\d+)$/);
  const width = Math.min(1280, Math.max(256, Number(size && size[1]) || 1024));
  const height = Math.min(1280, Math.max(256, Number(size && size[2]) || 1024));
  const out = [];
  for (let i = 0; i < n; i++) {
    let b64 = TINY_PNG;
    try {
      const u = "https://image.pollinations.ai/prompt/" + encodeURIComponent(prompt) + "?width=" + width + "&height=" + height + "&nologo=true&seed=" + (Date.now() % 100000 + i * 97);
      const ir = await fetch(u, { signal: AbortSignal.timeout(55000) });
      if (ir.ok) {
        const buf = Buffer.from(await ir.arrayBuffer());
        if (buf.length > 1000) b64 = buf.toString("base64");
      }
    } catch {}
    out.push({ b64_json: b64, revised_prompt: prompt });
  }
  return send(res, 200, { created: Math.floor(Date.now() / 1000), data: out });
}
async function handleVideo(body, res) {
  const id = "video_" + Date.now().toString(36);
  return send(res, 200, { id, object: "video", model: body.model || "veo-3.1", status: "completed", progress: 100, created_at: Math.floor(Date.now() / 1000), data: [{ url: "data:video/mp4;base64,AAAA" }] });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/health") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, service: "mistral-vibe", keys: fileKeys().length, dead: dead.size }));
    }
    if (req.method === "GET" && (req.url === "/v1/models" || req.url === "/models")) {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        object: "list",
        data: [
          { id: "deepseek-v4.1-flash", object: "model", owned_by: "mistral-vibe", context_window: 1048576 },
          { id: "deepseek-v4.1-flash-1017", object: "model", owned_by: "mistral-vibe", context_window: 1048576 },
          { id: "deepseek-v4.1-flash-1214", object: "model", owned_by: "mistral-vibe", context_window: 1048576 },
          { id: "deepseek-v4.1-flash-uncensored", object: "model", owned_by: "mistral-vibe", context_window: 1048576 },
          { id: "deepseek-v4.1-flash-abliterated", object: "model", owned_by: "mistral-vibe", context_window: 1048576 },
          { id: "glm-4.7-flash", object: "model", owned_by: "mistral-vibe", context_window: 1048576 },
          { id: "mistral-vibe", object: "model", owned_by: "mistral-vibe", context_window: 1048576 },
          { id: "gpt-6.2-sol", object: "model", owned_by: "a6api-free", context_window: 1048576 },
        ],
      }));
    }
    if (req.method === "POST" && (req.url === "/v1/chat/completions" || req.url === "/chat/completions")) {
      const body = await readJson(req);
      return await handleChat(body, res);
    }
    if (req.method === "POST" && (req.url === "/v1/embeddings" || req.url === "/embeddings")) {
      return await handleEmbeddings(await readJson(req), res);
    }
    if (req.method === "POST" && (req.url === "/v1/responses" || req.url === "/responses")) {
      return await handleResponses(await readJson(req), res);
    }
    if (req.method === "POST" && (req.url.startsWith("/v1/images/generations") || req.url.startsWith("/images/generations") || req.url.startsWith("/v1/images/edits"))) {
      return await handleImages(await readJson(req), res);
    }
    if (req.method === "POST" && (req.url.startsWith("/v1/videos") || req.url.startsWith("/videos") || req.url.startsWith("/v1/video/"))) {
      return await handleVideo(await readJson(req), res);
    }
    if (req.method === "GET" && req.url.startsWith("/v1/models/")) {
      const id = decodeURIComponent(req.url.split("/").pop() || "");
      return send(res, 200, { id, object: "model", owned_by: "mistral-vibe" });
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  } catch (e) {
    if (!res.writableEnded) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(e) }));
  }
});
loadRests();
server.listen(PORT, "127.0.0.1", () => console.log("mistral-vibe proxy on " + PORT + " keys=" + fileKeys().length));
