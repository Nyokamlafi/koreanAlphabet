// 間隔重複（Anki 風格 SM-2）與背誦進度儲存。瀏覽器以 window.SRS 使用，Node 可 require 測試。
(function (root) {
  const MIN = 60e3, DAY = 864e5;
  const CFG = {
    steps: [1, 10],        // 學習步驟（分鐘）
    relearnSteps: [10],    // 忘記後的重學步驟（分鐘）
    graduate: 1,           // 學會後第一次間隔（天）
    easyGraduate: 4,       // 新字直接選「簡單」的間隔（天）
    startEase: 2.5, minEase: 1.3, hardFactor: 1.2, easyBonus: 1.3,
    dayStartHour: 4,       // 每天凌晨 4 點換日
    learnAheadMin: 20,     // 沒有其他卡片時，可提前複習學習中的卡片
  };
  const AGAIN = 1, HARD = 2, GOOD = 3, EASY = 4;

  // 以「凌晨 4 點」為界的本地日序號
  function dayIndex(ts) {
    const d = new Date(ts - CFG.dayStartHour * 3600e3);
    return Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) / DAY);
  }
  // 某日序號那天開始的時間（本地凌晨 4 點）
  function dayStart(idx) {
    const d = new Date(idx * DAY);
    return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), CFG.dayStartHour).getTime();
  }

  function newCard() {
    return { s: "new", step: 0, ease: CFG.startEase, ivl: 0, due: 0, reps: 0, lapses: 0 };
  }

  // 依評分計算下一個狀態（不修改傳入的卡片）
  function answer(card, rating, now) {
    const c = { ...(card || newCard()) };
    c.reps++;
    c.last = now;
    const learnIn = (min) => { c.due = now + min * MIN; };
    const reviewIn = (days) => {
      c.s = "review";
      c.step = 0;
      c.ivl = Math.max(1, Math.round(days));
      c.due = dayStart(dayIndex(now) + c.ivl);
    };

    if (c.s === "review") {
      if (rating === AGAIN) {
        c.lapses++;
        c.ease = Math.max(CFG.minEase, c.ease - 0.2);
        c.s = "relearn"; c.step = 0; c.ivl = 1;
        learnIn(CFG.relearnSteps[0]);
      } else if (rating === HARD) {
        c.ease = Math.max(CFG.minEase, c.ease - 0.15);
        reviewIn(Math.max(c.ivl + 1, c.ivl * CFG.hardFactor));
      } else if (rating === GOOD) {
        reviewIn(Math.max(c.ivl + 1, c.ivl * c.ease));
      } else {
        c.ease += 0.15;
        reviewIn(Math.max(c.ivl + 1, c.ivl * c.ease * CFG.easyBonus));
      }
      return c;
    }

    // 新卡、學習中、重學中
    const relearn = c.s === "relearn";
    const steps = relearn ? CFG.relearnSteps : CFG.steps;
    if (c.s === "new") c.s = "learn";
    if (rating === AGAIN) {
      c.step = 0;
      learnIn(steps[0]);
    } else if (rating === HARD) {
      const cur = steps[c.step], nxt = steps[c.step + 1];
      learnIn(nxt ? (cur + nxt) / 2 : cur * 1.5);
    } else if (rating === GOOD) {
      if (c.step + 1 < steps.length) {
        c.step++;
        learnIn(steps[c.step]);
      } else {
        reviewIn(relearn ? c.ivl : CFG.graduate);
      }
    } else {
      reviewIn(relearn ? c.ivl + 1 : CFG.easyGraduate);
    }
    return c;
  }

  // 四個評分各自的下次時間（給按鈕顯示）
  function preview(card, now) {
    return [AGAIN, HARD, GOOD, EASY].map((r) => {
      const c = answer(card, r, now);
      return c.s === "review" ? fmt(c.ivl * DAY) : fmt(c.due - now);
    });
  }
  function fmt(ms) {
    const m = Math.round(ms / MIN);
    if (m < 60) return `${Math.max(1, m)}分`;
    if (m < 60 * 20) return `${Math.round(m / 60)}小時`;
    const d = Math.round(ms / DAY);
    if (d < 31) return `${Math.max(1, d)}天`;
    if (d < 365) return `${(d / 30).toFixed(1).replace(/\.0$/, "")}個月`;
    return `${(d / 365).toFixed(1).replace(/\.0$/, "")}年`;
  }

  // 今日佇列。state: { cards: {id: card}, days: {日序號: {newIds: [], rev: n}} }
  // words: 依學習順序排好的單字；settings: { newPerDay, revPerDay }
  function buildQueue(state, words, settings, now) {
    const today = dayIndex(now);
    const day = state.days[today] || { newIds: [], rev: 0 };
    const learning = [], review = [], fresh = [];
    for (const w of words) {
      const c = state.cards[w.id];
      if (!c) continue;
      if (c.s === "learn" || c.s === "relearn") learning.push(w);
      else if (c.s === "review" && dayIndex(c.due) <= today) review.push(w);
    }
    learning.sort((a, b) => state.cards[a.id].due - state.cards[b.id].due);
    review.sort((a, b) => state.cards[a.id].due - state.cards[b.id].due);
    const revLeft = Math.max(0, settings.revPerDay - day.rev);
    const newLeft = Math.max(0, settings.newPerDay - day.newIds.length);
    for (const w of words) {
      if (fresh.length >= newLeft) break;
      if (!state.cards[w.id]) fresh.push(w);
    }
    return { learning, review: review.slice(0, revLeft), fresh, today };
  }

  // 從佇列挑下一張：到期的學習卡 > 複習卡 > 新卡 > 可提前的學習卡
  function pick(q, state, now) {
    const due = (w) => state.cards[w.id].due;
    if (q.learning.length && due(q.learning[0]) <= now) return q.learning[0];
    if (q.review.length) return q.review[0];
    if (q.fresh.length) return q.fresh[0];
    if (q.learning.length && due(q.learning[0]) <= now + CFG.learnAheadMin * MIN) return q.learning[0];
    return null;
  }

  // 記錄一次評分並更新今日統計（直接修改 state）
  function record(state, id, rating, now) {
    const today = dayIndex(now);
    const day = (state.days[today] ||= { newIds: [], rev: 0 });
    const card = state.cards[id];
    if (!card) day.newIds.push(id);
    else if (card.s === "review") day.rev++;
    state.cards[id] = answer(card, rating, now);
    return state.cards[id];
  }

  // 儲存：目前用 localStorage；之後換成 Worker／Turso 版本時介面不變
  function localStore(key = "ko-srs-v1") {
    const empty = () => ({ v: 1, cards: {}, days: {} });
    return {
      load() {
        try {
          return { ...empty(), ...JSON.parse(localStorage.getItem(key)) };
        } catch {
          return empty();
        }
      },
      save(state) {
        localStorage.setItem(key, JSON.stringify(state));
      },
      saveReview(state /* , id, rating, now */) {
        this.save(state);
      },
      export(state) {
        return JSON.stringify({ ...state, exported: new Date().toISOString() });
      },
      import(text) {
        const s = JSON.parse(text);
        if (!s || typeof s.cards !== "object" || typeof s.days !== "object") throw new Error("格式不符");
        const state = { v: 1, cards: s.cards, days: s.days };
        this.save(state);
        return state;
      },
    };
  }

  const SRS = { CFG, AGAIN, HARD, GOOD, EASY, dayIndex, dayStart, newCard, answer, preview, fmt, buildQueue, pick, record, localStore };
  if (typeof module !== "undefined" && module.exports) module.exports = SRS;
  else root.SRS = SRS;
})(this);
