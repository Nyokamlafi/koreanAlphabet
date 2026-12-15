// 與 Cloudflare Worker 溝通：背誦進度同步（Turso）、閱讀文章（Gemini）、文章語音（TTS）。
// Worker 網址與通關密碼只存在這台裝置的 localStorage。
(function (root) {
  const CONF_KEY = "ko-api";
  const PENDING_KEY = "ko-srs-pending";

  // 網站由 Worker 提供時（不是 GitHub Pages、也不是本機預覽），API 就在同一個網址
  const sameOrigin = !/github\.io$|^localhost$|^127\./.test(location.hostname) && location.protocol === "https:";
  const conf = () => {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(CONF_KEY)) || {}; } catch { /* 沒有設定 */ }
    if (!c.url && sameOrigin) c.url = location.origin;
    return c;
  };
  const base = (url) => url.replace(/\/+$/, "").replace(/\/api$/, "") + "/api";
  const pending = () => {
    try { return JSON.parse(localStorage.getItem(PENDING_KEY)) || []; } catch { return []; }
  };
  const savePending = (list) => localStorage.setItem(PENDING_KEY, JSON.stringify(list));

  async function req(path, { method = "GET", body, raw = false } = {}) {
    const { url, token } = conf();
    if (!url || !token) throw new Error("尚未設定 Worker 網址與通關密碼");
    let res;
    try {
      res = await fetch(base(url) + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw Object.assign(new Error("連不上 Worker（離線或網址錯誤）"), { offline: true });
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw Object.assign(new Error(err.error || `HTTP ${res.status}`), { status: res.status });
    }
    return raw ? res : res.json();
  }

  const API = {
    configured: () => !!(conf().url && conf().token),
    conf,
    sameOrigin,
    setConf(url, token) {
      localStorage.setItem(CONF_KEY, JSON.stringify({ url: url.trim(), token: token.trim() }));
    },
    pendingCount: () => pending().length,
    pendingList: () => pending(),
    // 記一筆評分，等待上傳
    queue(item) {
      const list = pending();
      list.push(item);
      savePending(list);
    },
    // 先上傳待送的評分，再取回伺服器上的完整進度（伺服器為準）
    async sync() {
      const list = pending();
      let state;
      for (let i = 0; i < list.length; i += 500) {
        state = await req("/reviews", { method: "POST", body: { reviews: list.slice(i, i + 500) } });
      }
      // 只移除已上傳的部分（上傳期間新增的評分留待下次）
      savePending(pending().slice(list.length));
      return state || req("/state");
    },
    importState: (state) => req("/import", { method: "POST", body: { cards: state.cards, days: state.days } }),
    putSettings: (study, limits) => req("/settings", { method: "PUT", body: { study, limits } }),
    article: (words, known, level) => req("/article", { method: "POST", body: { words, known, level } }),
    getArticle: (id) => req(`/articles/${id}`),
    async tts(text) {
      const res = await req("/tts", { method: "POST", body: { text }, raw: true });
      return URL.createObjectURL(await res.blob());
    },
  };
  root.API = API;
})(this);
