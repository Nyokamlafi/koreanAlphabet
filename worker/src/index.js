// 背單字後端：保管金鑰，代為存取 Turso（背誦進度）、Gemini（閱讀文章）、Google TTS（文章語音）。
// 同時提供網站（site/，見 wrangler.toml 的 [assets]）；API 在 /api/*，都要帶 Authorization: Bearer <APP_TOKEN>。
import { createClient } from "@libsql/client/web";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS cards (word_id INTEGER PRIMARY KEY, data TEXT NOT NULL, last INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS days (day INTEGER PRIMARY KEY, new_ids TEXT NOT NULL DEFAULT '[]', rev INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, word_id INTEGER NOT NULL, rating INTEGER NOT NULL, ts INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS articles (id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL, title TEXT NOT NULL, word_ids TEXT NOT NULL, body TEXT NOT NULL, model TEXT)`,
  `CREATE TABLE IF NOT EXISTS usage (date TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (date, kind))`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tts_cache (hash TEXT PRIMARY KEY, audio TEXT NOT NULL, created INTEGER NOT NULL)`,
];
const DEFAULT_LIMITS = { article: 10, tts: 300 };
const AUTH_FAIL_LIMIT = 20; // 同一 IP 每天最多錯幾次密碼

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let schemaReady = false;
const REQUIRED = ["TURSO_URL", "TURSO_AUTH_TOKEN", "APP_TOKEN", "GEMINI_API_KEY", "GOOGLE_TTS_KEY"];

// 去掉貼上祕密時多出的前後空白與引號
const tidy = (v) => String(v ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();

// 檢查祕密是否齊全；只回報缺少的名稱，不回報任何值
function loadEnv(raw) {
  const env = { ...raw };
  for (const k of REQUIRED) env[k] = tidy(raw[k]);
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length) throw new HttpError(500, `Worker 設定不完整，缺少祕密：${missing.join("、")}`);
  if (!/^(libsql|https):\/\//.test(env.TURSO_URL)) {
    throw new HttpError(500, "TURSO_URL 格式不對，應為 libsql://<資料庫>-<組織>.turso.io");
  }
  return env;
}

function db(env) {
  return createClient({ url: env.TURSO_URL, authToken: env.TURSO_AUTH_TOKEN });
}
async function ensureSchema(client) {
  if (schemaReady) return;
  await client.batch(SCHEMA, "write");
  schemaReady = true;
}

// ---------- 共用 ----------
function cors(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim());
  return {
    "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] || "",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

function today(env) {
  const off = parseInt(env.TZ_OFFSET_MIN || "480") * 60e3;
  return new Date(Date.now() + off).toISOString().slice(0, 10);
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function checkAuth(req, env, client) {
  const ip = req.headers.get("CF-Connecting-IP") || "local";
  const kind = `authfail:${ip}`;
  const date = today(env);
  const fails = await client.execute({ sql: "SELECT n FROM usage WHERE date = ? AND kind = ?", args: [date, kind] });
  if (fails.rows.length && Number(fails.rows[0].n) >= AUTH_FAIL_LIMIT) {
    throw new HttpError(429, "密碼錯誤次數過多，今天暫時封鎖");
  }
  const given = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  // 比對雜湊值，長度固定，用 timingSafeEqual 避免時間差洩漏
  const [a, b] = await Promise.all([given, env.APP_TOKEN || ""].map(async (s) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))));
  if (!env.APP_TOKEN || !crypto.subtle.timingSafeEqual(a, b)) {
    await bump(client, date, kind);
    throw new HttpError(401, "通關密碼錯誤");
  }
}

// ---------- 用量 ----------
async function bump(client, date, kind) {
  await client.execute({
    sql: "INSERT INTO usage (date, kind, n) VALUES (?, ?, 1) ON CONFLICT (date, kind) DO UPDATE SET n = n + 1",
    args: [date, kind],
  });
}

async function getSettings(client) {
  const rs = await client.execute("SELECT key, value FROM settings");
  return Object.fromEntries(rs.rows.map((r) => [r.key, JSON.parse(r.value)]));
}

function limitsOf(settings, env) {
  const cap = { article: parseInt(env.MAX_ARTICLE_PER_DAY || "30"), tts: parseInt(env.MAX_TTS_PER_DAY || "1000") };
  const lim = { ...DEFAULT_LIMITS, ...(settings.limits || {}) };
  return { article: Math.min(lim.article, cap.article), tts: Math.min(lim.tts, cap.tts), cap };
}

async function usageToday(client, env, settings) {
  const date = today(env);
  const rs = await client.execute({ sql: "SELECT kind, n FROM usage WHERE date = ? AND kind IN ('article', 'tts')", args: [date] });
  const used = Object.fromEntries(rs.rows.map((r) => [r.kind, Number(r.n)]));
  const lim = limitsOf(settings, env);
  return {
    date,
    article: { used: used.article || 0, limit: lim.article, cap: lim.cap.article },
    tts: { used: used.tts || 0, limit: lim.tts, cap: lim.cap.tts },
  };
}

async function requireQuota(client, env, kind) {
  const u = await usageToday(client, env, await getSettings(client));
  if (u[kind].used >= u[kind].limit) {
    throw new HttpError(429, `今天的${kind === "article" ? "文章" : "語音"}額度已用完（${u[kind].used}/${u[kind].limit}）`);
  }
}

// ---------- 進度 ----------
async function getState(client, env) {
  const [cards, days, articles, settings] = await Promise.all([
    client.execute("SELECT word_id, data FROM cards"),
    client.execute("SELECT day, new_ids, rev FROM days"),
    client.execute("SELECT id, created, title, word_ids FROM articles ORDER BY id DESC LIMIT 50"),
    getSettings(client),
  ]);
  return {
    cards: Object.fromEntries(cards.rows.map((r) => [r.word_id, JSON.parse(r.data)])),
    days: Object.fromEntries(days.rows.map((r) => [r.day, { newIds: JSON.parse(r.new_ids), rev: Number(r.rev) }])),
    articles: articles.rows.map((r) => ({ id: Number(r.id), created: Number(r.created), title: r.title, words: JSON.parse(r.word_ids).length })),
    settings,
    usage: await usageToday(client, env, settings),
  };
}

const int = (v, name) => {
  if (!Number.isInteger(v)) throw new HttpError(400, `${name} 必須是整數`);
  return v;
};

// 上傳評分紀錄：卡片以較新的 last 為準；當天新字、複習數合併
async function postReviews(client, body) {
  const list = Array.isArray(body.reviews) ? body.reviews : [];
  if (list.length > 500) throw new HttpError(400, "一次最多 500 筆");
  const dayIds = [...new Set(list.map((r) => int(r.day, "day")))];
  const existing = dayIds.length
    ? await client.execute({ sql: `SELECT day, new_ids, rev FROM days WHERE day IN (${dayIds.map(() => "?").join(",")})`, args: dayIds })
    : { rows: [] };
  const days = Object.fromEntries(existing.rows.map((r) => [r.day, { newIds: JSON.parse(r.new_ids), rev: Number(r.rev) }]));
  const stmts = [];
  for (const r of list) {
    const id = int(r.id, "id"), ts = int(r.ts, "ts");
    if (!r.card || typeof r.card !== "object") throw new HttpError(400, "缺少 card");
    stmts.push({
      sql: `INSERT INTO cards (word_id, data, last) VALUES (?, ?, ?)
            ON CONFLICT (word_id) DO UPDATE SET data = excluded.data, last = excluded.last WHERE excluded.last >= cards.last`,
      args: [id, JSON.stringify(r.card), ts],
    });
    stmts.push({ sql: "INSERT INTO reviews (word_id, rating, ts) VALUES (?, ?, ?)", args: [id, int(r.rating, "rating"), ts] });
    const d = (days[r.day] ||= { newIds: [], rev: 0 });
    if (r.wasNew && !d.newIds.includes(id)) d.newIds.push(id);
    if (r.wasReview) d.rev++;
  }
  for (const [day, d] of Object.entries(days)) {
    stmts.push({
      sql: "INSERT INTO days (day, new_ids, rev) VALUES (?, ?, ?) ON CONFLICT (day) DO UPDATE SET new_ids = excluded.new_ids, rev = excluded.rev",
      args: [Number(day), JSON.stringify(d.newIds), d.rev],
    });
  }
  if (stmts.length) await client.batch(stmts, "write");
}

// 匯入：以上傳的進度整個取代（第一次從瀏覽器搬到 Turso、或從備份還原）
async function postImport(client, body) {
  const cards = body.cards && typeof body.cards === "object" ? body.cards : {};
  const days = body.days && typeof body.days === "object" ? body.days : {};
  const stmts = ["DELETE FROM cards", "DELETE FROM days"];
  for (const [id, c] of Object.entries(cards)) {
    stmts.push({ sql: "INSERT INTO cards (word_id, data, last) VALUES (?, ?, ?)", args: [Number(id), JSON.stringify(c), Number(c.last) || 0] });
  }
  for (const [day, d] of Object.entries(days)) {
    stmts.push({ sql: "INSERT INTO days (day, new_ids, rev) VALUES (?, ?, ?)", args: [Number(day), JSON.stringify(d.newIds || []), Number(d.rev) || 0] });
  }
  await client.batch(stmts, "write");
}

async function putSettings(client, env, body) {
  const s = await getSettings(client);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v) || 0));
  const { cap } = limitsOf(s, env);
  const next = {
    study: {
      newPerDay: clamp(body.study?.newPerDay ?? 10, 0, 200),
      revPerDay: clamp(body.study?.revPerDay ?? 100, 0, 2000),
      level: body.study?.level === "B" ? "B" : "A",
    },
    limits: {
      article: clamp(body.limits?.article ?? DEFAULT_LIMITS.article, 0, cap.article),
      tts: clamp(body.limits?.tts ?? DEFAULT_LIMITS.tts, 0, cap.tts),
    },
  };
  await client.batch(Object.entries(next).map(([k, v]) => ({
    sql: "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    args: [k, JSON.stringify(v)],
  })), "write");
}

// ---------- 文章 ----------
const ARTICLE_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    titleZh: { type: "STRING" },
    sentences: { type: "ARRAY", items: { type: "OBJECT", properties: { ko: { type: "STRING" }, zh: { type: "STRING" } }, required: ["ko", "zh"] } },
    used: { type: "ARRAY", items: { type: "OBJECT", properties: { id: { type: "INTEGER" }, form: { type: "STRING" } }, required: ["id", "form"] } },
  },
  required: ["title", "titleZh", "sentences", "used"],
};

const clean = (s, max) => String(s ?? "").replace(/[\r\n\t]/g, " ").slice(0, max);

function articlePrompt(words, known, level) {
  const list = words.map((w) => `- id ${w.id}：${w.ko}（${w.zh}）`).join("\n");
  const knownText = known.length ? known.join("、") : "（尚無）";
  return `你是韓語老師，學生的母語是繁體中文，程度是${level === "B" ? "中級" : "初級"}。
請寫一篇韓語短文，讓學生複習今天新學的單字。

今天新學的單字（每一個都必須在文章中出現，可依文法變化詞形）：
${list}

學生已學過的單字（其他用字盡量只用這些和最基本的詞彙）：
${knownText}

要求：
- 生活情境或小故事，內容自然，句子簡短，使用해요體。
- 全文約 ${Math.min(120 + words.length * 15, 400)} 個韓文字（不含空白）。
- sentences：逐句列出韓文原文（ko）與自然的繁體中文翻譯（zh）。
- title／titleZh：韓文標題與中文標題。
- used：每個新單字一筆，id 為上面的 id，form 為文章中含有該字的「完整詞組」（以空白分隔的一整段，連同助詞、語尾，不含標點），必須與原文完全相同，例如 시장에、갔어요、먹고。`;
}

// 主模型塞車（503）時重試，仍失敗就換備用模型
async function gemini(env, prompt, schema) {
  const models = [env.GEMINI_MODEL || "gemini-flash-latest", ...(env.GEMINI_FALLBACK_MODELS || "").split(",")]
    .map((m) => m.trim()).filter((m, i, a) => m && a.indexOf(m) === i);
  let last;
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await geminiOnce(env, model, prompt, schema);
      } catch (e) {
        last = e;
        if (!e.busy) throw e;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }
  throw new HttpError(503, `Gemini 目前太忙（已試 ${models.join("、")}），請過幾分鐘再試`);
}

async function geminiOnce(env, model, prompt, schema) {
  const call = (thinking) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json", responseSchema: schema, temperature: 0.8,
        // 寫短文不需要「思考」，關掉可大幅縮短等待時間
        ...(thinking ? { thinkingConfig: { thinkingBudget: parseInt(env.GEMINI_THINKING_BUDGET ?? "0") } } : {}),
      },
    }),
  });
  let res = await call(true);
  if (res.status === 400) res = await call(false); // 不支援 thinkingConfig 的模型
  if (res.status === 429) throw new HttpError(429, "Gemini 免費額度已用完或請求太頻繁，請稍後再試");
  if (res.status === 503 || res.status === 500) throw Object.assign(new HttpError(503, "Gemini 暫時無法使用"), { busy: true });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const why = [err.error?.status, err.error?.message].filter(Boolean).join("：").slice(0, 300);
    throw new HttpError(502, `Gemini 回應錯誤（HTTP ${res.status}，模型 ${model}）${why ? "：" + why : ""}`);
  }
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("");
  try {
    return { model, out: JSON.parse(text) };
  } catch {
    throw new HttpError(502, "Gemini 回傳的格式無法解析，請再試一次");
  }
}

async function postArticle(client, env, body) {
  const words = (Array.isArray(body.words) ? body.words : []).slice(0, 30)
    .map((w) => ({ id: int(w.id, "id"), ko: clean(w.ko, 30), zh: clean(w.zh, 60) }))
    .filter((w) => w.ko);
  if (!words.length) throw new HttpError(400, "沒有新單字");
  const known = (Array.isArray(body.known) ? body.known : []).slice(0, 400).map((k) => clean(k, 30)).filter(Boolean);
  await requireQuota(client, env, "article");
  const { model, out } = await gemini(env, articlePrompt(words, known, body.level), ARTICLE_SCHEMA);
  await bump(client, today(env), "article");

  // 把模型回報的詞形對齊到文章裡完整的詞組（以空白分隔、去掉標點）
  const tokens = (out.sentences || []).flatMap((s) => String(s.ko).split(/\s+/))
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
  const used = (out.used || [])
    .filter((u) => words.some((w) => w.id === u.id) && u.form)
    .map((u) => ({ id: u.id, form: tokens.includes(u.form) ? u.form : tokens.find((t) => t.includes(u.form)) }))
    .filter((u) => u.form);
  const missing = words.filter((w) => !used.some((u) => u.id === w.id)).map((w) => w.id);
  const article = {
    title: clean(out.title, 100), titleZh: clean(out.titleZh, 100),
    sentences: (out.sentences || []).map((s) => ({ ko: clean(s.ko, 400), zh: clean(s.zh, 400) })),
    used, missing, words,
  };
  const rs = await client.execute({
    sql: "INSERT INTO articles (created, title, word_ids, body, model) VALUES (?, ?, ?, ?, ?) RETURNING id, created",
    args: [Date.now(), article.title, JSON.stringify(words.map((w) => w.id)), JSON.stringify(article), model],
  });
  return { id: Number(rs.rows[0].id), created: Number(rs.rows[0].created), model, ...article };
}

async function getArticle(client, id) {
  const rs = await client.execute({ sql: "SELECT id, created, body, model FROM articles WHERE id = ?", args: [id] });
  if (!rs.rows.length) throw new HttpError(404, "找不到這篇文章");
  const r = rs.rows[0];
  return { id: Number(r.id), created: Number(r.created), model: r.model, ...JSON.parse(r.body) };
}

// ---------- 語音 ----------
async function postTts(client, env, body) {
  const text = clean(body.text, 400).trim();
  if (!text) throw new HttpError(400, "沒有文字");
  const voice = env.TTS_VOICE || "ko-KR-Standard-D";
  const hash = await sha256(`${voice}\n${text}`);
  const hit = await client.execute({ sql: "SELECT audio FROM tts_cache WHERE hash = ?", args: [hash] });
  let b64;
  if (hit.rows.length) {
    b64 = hit.rows[0].audio; // 快取命中不計入用量
  } else {
    await requireQuota(client, env, "tts");
    const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": env.GOOGLE_TTS_KEY },
      body: JSON.stringify({ input: { text }, voice: { languageCode: "ko-KR", name: voice }, audioConfig: { audioEncoding: "MP3" } }),
    });
    if (!res.ok) throw new HttpError(502, `語音服務錯誤（HTTP ${res.status}）`);
    b64 = (await res.json()).audioContent;
    await bump(client, today(env), "tts");
    await client.execute({ sql: "INSERT OR IGNORE INTO tts_cache (hash, audio, created) VALUES (?, ?, ?)", args: [hash, b64, Date.now()] });
  }
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=2592000" } });
}

// ---------- 路由 ----------
async function route(req, rawEnv) {
  const env = loadEnv(rawEnv);
  const url = new URL(req.url);
  const client = db(env);
  await ensureSchema(client);
  await checkAuth(req, env, client);
  const body = req.method === "POST" || req.method === "PUT" ? await req.json().catch(() => ({})) : null;
  const p = url.pathname.replace(/^\/api(?=\/)/, "");

  if (req.method === "GET" && p === "/state") return json(await getState(client, env));
  if (req.method === "POST" && p === "/reviews") {
    await postReviews(client, body);
    return json(await getState(client, env));
  }
  if (req.method === "POST" && p === "/import") {
    await postImport(client, body);
    return json(await getState(client, env));
  }
  if (req.method === "PUT" && p === "/settings") {
    await putSettings(client, env, body);
    return json(await getState(client, env));
  }
  if (req.method === "POST" && p === "/article") return json(await postArticle(client, env, body));
  const m = p.match(/^\/articles\/(\d+)$/);
  if (req.method === "GET" && m) return json(await getArticle(client, Number(m[1])));
  if (req.method === "DELETE" && m) {
    await client.execute({ sql: "DELETE FROM articles WHERE id = ?", args: [Number(m[1])] });
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/tts") return postTts(client, env, body);
  throw new HttpError(404, "沒有這個路徑");
}

export default {
  async fetch(req, env) {
    // 網站檔案由 [assets] 直接提供；只有 /api/* 會進到這裡
    if (!new URL(req.url).pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }
    const headers = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
    let res;
    try {
      res = await route(req, env);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      res = json({ error: e instanceof HttpError ? e.message : "伺服器錯誤" }, status);
    }
    for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
    return res;
  },
};
