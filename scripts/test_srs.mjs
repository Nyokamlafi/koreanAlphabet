// 間隔重複計算測試：node --test scripts/test_srs.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const SRS = createRequire(import.meta.url)("../site/srs.js");
const { AGAIN, HARD, GOOD, EASY, answer, dayIndex, dayStart } = SRS;
const MIN = 60e3, DAY = 864e5;
const NOW = new Date(2026, 11, 15, 20, 0).getTime(); // 晚上 8 點
const daysLater = (c) => dayIndex(c.due) - dayIndex(NOW);

test("換日在凌晨 4 點", () => {
  const before = new Date(2026, 11, 16, 3, 59).getTime();
  const after = new Date(2026, 11, 16, 4, 0).getTime();
  assert.equal(dayIndex(before), dayIndex(NOW));
  assert.equal(dayIndex(after), dayIndex(NOW) + 1);
  assert.equal(dayStart(dayIndex(after)), after);
});

test("新卡：學習步驟 1 分 → 10 分 → 畢業 1 天", () => {
  let c = answer(null, GOOD, NOW);
  assert.equal(c.s, "learn");
  assert.equal(c.due - NOW, 10 * MIN);
  c = answer(c, GOOD, NOW);
  assert.equal(c.s, "review");
  assert.equal(c.ivl, 1);
  assert.equal(daysLater(c), 1);
  assert.equal(answer(null, AGAIN, NOW).due - NOW, 1 * MIN);
});

test("新卡選困難：介於兩個步驟之間", () => {
  assert.equal(answer(null, HARD, NOW).due - NOW, 5.5 * MIN);
});

test("新卡選簡單：直接 4 天", () => {
  const c = answer(null, EASY, NOW);
  assert.equal(c.s, "review");
  assert.equal(c.ivl, 4);
  assert.equal(c.ease, 2.5);
});

const review = { s: "review", step: 0, ease: 2.5, ivl: 10, due: NOW, reps: 3, lapses: 0 };

test("複習卡：良好 → 間隔 × ease", () => {
  const c = answer(review, GOOD, NOW);
  assert.equal(c.ivl, 25);
  assert.equal(c.ease, 2.5);
  assert.equal(daysLater(c), 25);
});

test("複習卡：困難 → 間隔 × 1.2，ease − 0.15", () => {
  const c = answer(review, HARD, NOW);
  assert.equal(c.ivl, 12);
  assert.equal(c.ease, 2.35);
});

test("複習卡：簡單 → 間隔 × ease × 1.3，ease + 0.15", () => {
  const c = answer(review, EASY, NOW);
  assert.equal(c.ease, 2.65);
  assert.equal(c.ivl, Math.round(10 * 2.65 * 1.3));
});

test("複習卡：重來 → 重學 10 分，ease − 0.2，之後間隔 1 天", () => {
  let c = answer(review, AGAIN, NOW);
  assert.equal(c.s, "relearn");
  assert.equal(c.lapses, 1);
  assert.equal(c.ease, 2.3);
  assert.equal(c.due - NOW, 10 * MIN);
  c = answer(c, GOOD, NOW);
  assert.equal(c.s, "review");
  assert.equal(c.ivl, 1);
});

test("按鈕預覽：新卡顯示 1分／6分／10分／4天", () => {
  assert.deepEqual(SRS.preview(null, NOW), ["1分", "6分", "10分", "4天"]);
});

test("ease 下限 1.3", () => {
  let c = { ...review, ease: 1.35 };
  c = answer(c, AGAIN, NOW);
  assert.equal(c.ease, 1.3);
});

test("今日佇列：新字上限、到期複習、已背數量", () => {
  const words = Array.from({ length: 30 }, (_, i) => ({ id: i + 1 }));
  const state = { cards: {}, days: {} };
  const settings = { newPerDay: 5, revPerDay: 100 };
  let q = SRS.buildQueue(state, words, settings, NOW);
  assert.deepEqual(q.fresh.map((w) => w.id), [1, 2, 3, 4, 5]);
  SRS.record(state, 1, EASY, NOW);
  SRS.record(state, 2, GOOD, NOW);
  q = SRS.buildQueue(state, words, settings, NOW);
  assert.equal(q.fresh.length, 3);
  assert.deepEqual(q.learning.map((w) => w.id), [2]);
  assert.equal(SRS.pick(q, state, NOW).id, 3); // 學習卡未到期，先背新字
  // 4 天後：卡片 1 到期，今日新字重新計算
  const later = NOW + 4 * DAY;
  q = SRS.buildQueue(state, words, settings, later);
  assert.deepEqual(q.review.map((w) => w.id), [1]);
  assert.equal(q.fresh.length, 5);
});
