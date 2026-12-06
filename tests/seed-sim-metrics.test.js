/** Phần sinh dữ liệu mô phỏng của scripts/seed-sim-metrics.js (hàm thuần, không ghi DB): nhãn mô phỏng, số người đứng trước tính thật, giới hạn điểm. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { plan, SIM_TAG } = require("../scripts/seed-sim-metrics");

const T0 = Date.UTC(2031, 5, 10, 1, 0, 0); // mốc thời gian tuỳ ý
const visit = (id, o) => {
  const checkInMs = T0 + o.inMin * 60000;
  const startMs = checkInMs + o.wait * 60000;
  return { id, doctorId: 1, day: "2031-06-10", ownerId: 100 + id, hasPred: 0, hasFb: 0, checkInMs, startMs, wait: o.wait, dur: o.dur || 10 };
};

test("mọi dự đoán mô phỏng đều có dấu simulated và mốc 15'/người tính thật từ số người đứng trước", () => {
  // A vào 0', khám lúc 0'; B vào 1', khám lúc 11' (A xong lúc 10'); C vào 2', khám lúc 21'. Lúc B vào: A đang khám (A.startMs=0 < B.in nên không tính "chưa bắt đầu")
  const vs = [visit(1, { inMin: 0, wait: 0 }), visit(2, { inMin: 1, wait: 10 }), visit(3, { inMin: 2, wait: 19 })];
  const { preds } = plan(vs);
  assert.equal(preds.length, 3);
  for (const p of preds) {
    assert.equal(p.features.simulated, true);
    assert.equal(p.features.basis, "history");
    assert.equal(p.features.model_version, null); // không gán phiên bản ML
    assert.ok(p.predictedWaitMin >= 0 && p.actualWaitMin >= 0);
  }
  const byId = Object.fromEntries(preds.map((p) => [p.visitId, p.features]));
  assert.equal(byId[1].ahead_count, 0);
  assert.equal(byId[2].ahead_count, 0); // A đã bắt đầu khám trước khi B vào
  assert.equal(byId[3].ahead_count, 1); // B vào trước C và chưa bắt đầu khám lúc C vào
  assert.equal(byId[3].const15_wait_min, 15);
});

test("không tạo lại dự đoán/đánh giá cho lượt đã có; không đánh giá lượt không có người đặt lịch", () => {
  const vs = [visit(1, { inMin: 0, wait: 5 }), visit(2, { inMin: 1, wait: 5 }), { ...visit(3, { inMin: 2, wait: 5 }), ownerId: null }];
  vs[0].hasPred = 1; vs[0].hasFb = 1;
  const { preds, fbs } = plan(vs);
  assert.ok(!preds.some((p) => p.visitId === 1));
  assert.ok(!fbs.some((f) => f.visitId === 1));
  assert.ok(!fbs.some((f) => f.visitId === 3));
});

test("đánh giá mô phỏng: điểm 1–5, mọi comment bắt đầu bằng nhãn [mô phỏng], chờ lâu thì điểm thấp hơn", () => {
  const many = (wait, n) => Array.from({ length: n }, (_, i) => visit(1000 * wait + i + 1, { inMin: i, wait }));
  const quick = plan(many(2, 400)).fbs, slow = plan(many(60, 400)).fbs;
  for (const f of [...quick, ...slow]) {
    assert.ok(f.rating >= 1 && f.rating <= 5);
    assert.ok(f.comment.startsWith(SIM_TAG));
    for (const k of ["waitRating", "doctorRating"]) assert.ok(f[k] === null || (f[k] >= 1 && f[k] <= 5));
  }
  const avg = (a) => a.reduce((s, f) => s + f.rating, 0) / a.length;
  assert.ok(quick.length > 100 && slow.length > 100);
  assert.ok(avg(quick) > avg(slow) + 1, `chờ ngắn ${avg(quick)} vs chờ dài ${avg(slow)}`);
});
