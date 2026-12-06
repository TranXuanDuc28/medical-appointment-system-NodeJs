/** Test độ chính xác ETA: phần tính toán thuần (không cần DB). */
const test = require("node:test");
const assert = require("node:assert/strict");
const { summarize, methodStats, aheadBand } = require("../src/services/ai/etaAccuracy");

const row = (id, over) => ({ id, date: "2031-06-10", doctorId: 1, eta: 10, actual: 10, baseline: 10, const15: 10, basis: "ml", ahead: 1, ...over });

test("methodStats: MAE, độ lệch có dấu và tỉ lệ trong ±5'/±10'", () => {
  const s = methodStats([[10, 8], [5, 10], [30, 10]]); // sai số +2, -5, +20
  assert.equal(s.mae, 9);
  assert.equal(s.bias, 5.7);
  assert.equal(s.within5Pct, 66.7);
  assert.equal(s.within10Pct, 66.7);
  assert.equal(methodStats([]).mae, null);
});

test("aheadBand chia nhóm theo số người phía trước", () => {
  assert.deepEqual([0, 1, 2, 3, 5, 6, null].map(aheadBand), ["0", "1-2", "1-2", "3-5", "3-5", "6+", "unknown"]);
});

test("summarize: ETA tốt hơn baseline và cố định 15' được phản ánh đúng", () => {
  const rows = [
    row(1, { eta: 10, actual: 10, baseline: 14, const15: 30 }),
    row(2, { eta: 20, actual: 22, baseline: 30, const15: 45, ahead: 3 }),
    row(3, { eta: 5, actual: 4, baseline: 8, const15: 15, date: "2031-06-11", doctorId: 2, basis: "history" }),
  ];
  const s = summarize(rows);
  assert.equal(s.overall.n, 3);
  assert.equal(s.overall.eta.mae, 1); // (0+2+1)/3
  assert.equal(s.overall.baseline.mae, 5.3); // (4+8+4)/3
  assert.equal(s.overall.const15.mae, 18); // (20+23+11)/3
  assert.equal(s.overall.improvementVsBaselinePct, 81.3); // (5.33-1)/5.33 trên cùng tập ca
  assert.equal(s.overall.improvementVsConst15Pct, 94.4);
  assert.deepEqual(s.byDay.map((d) => [d.date, d.n]), [["2031-06-10", 2], ["2031-06-11", 1]]);
  assert.deepEqual(s.byBasis.map((b) => [b.basis, b.n]).sort(), [["history", 1], ["ml", 2]]);
  assert.equal(s.byDoctor.length, 2);
  assert.equal(s.histogram.reduce((a, b) => a + b.count, 0), 3);
  assert.equal(s.histogram.find((b) => b.key === "-2..2").count, 3);
  assert.equal(s.samples[0].eta, 5); // mới nhất (id lớn nhất) đứng đầu
});

test("summarize: thiếu baseline/const15 vẫn tính ETA; tập rỗng không lỗi", () => {
  const s = summarize([row(1, { baseline: null, const15: null, eta: 12, actual: 9 })]);
  assert.equal(s.overall.eta.mae, 3);
  assert.equal(s.overall.eta.bias, 3);
  assert.equal(s.overall.baseline.mae, null);
  assert.equal(s.overall.improvementVsBaselinePct, null);
  const e = summarize([]);
  assert.equal(e.overall.n, 0);
  assert.equal(e.overall.eta.mae, null);
  assert.deepEqual(e.samples, []);
});

test("summarize: sai số âm (báo ngắn hơn thực tế) có độ lệch âm", () => {
  const s = summarize([row(1, { eta: 5, actual: 20 }), row(2, { eta: 10, actual: 25 })]);
  assert.equal(s.overall.eta.bias, -15);
  assert.equal(s.histogram.find((b) => b.key === "lt-10").count, 2);
});

test("summarize: đếm số ca mô phỏng để màn hình cảnh báo", () => {
  const s = summarize([row(1), row(2, { simulated: true }), row(3, { simulated: true })]);
  assert.equal(s.simulated, 2);
  assert.equal(summarize([row(1)]).simulated, 0);
});
