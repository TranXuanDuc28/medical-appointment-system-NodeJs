/**
 * Test đánh giá sau khám.
 *  - Phần thuần (kiểm tra đầu vào, tổng hợp): luôn chạy.
 *  - Phần DB (RUN_DB_TESTS=1): đánh giá thật trên lượt khám dựng sẵn; mọi dữ liệu được dọn sau khi chạy.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");
const fb = require("../src/services/feedbackService");

const enabled = process.env.RUN_DB_TESTS === "1";
const dbOpt = { skip: !enabled };
after(async () => { if (enabled) await require("../src/models/index").sequelize.close(); });

const row = (id, o = {}) => ({ id, date: "2031-06-10", doctorId: 1, rating: 5, waitRating: null, doctorRating: null, comment: null, actualWaitMin: 5, ...o });

test("submit từ chối đầu vào sai trước khi chạm DB", async () => {
  const bad = (p) => assert.rejects(() => fb.submit({ userId: 1, visitId: 1, rating: 5, ...p }), (e) => e.code === "BAD_REQUEST" && e.status === 400);
  await bad({ rating: undefined });
  await bad({ rating: 0 });
  await bad({ rating: 6 });
  await bad({ rating: 3.5 });
  await bad({ rating: "abc" });
  await bad({ waitRating: 9 });
  await bad({ doctorRating: -1 });
  await bad({ comment: "x".repeat(1001) });
  await bad({ visitId: "x" });
  await bad({ visitId: 0 });
});

test("summarize: điểm TB, phân bố, % hài lòng/không hài lòng", () => {
  const s = fb.summarize([row(1, { rating: 5 }), row(2, { rating: 4 }), row(3, { rating: 2 }), row(4, { rating: 1 })], { eligible: 8 });
  assert.equal(s.n, 4);
  assert.equal(s.avgRating, 3);
  assert.equal(s.satisfiedPct, 50);
  assert.equal(s.unsatisfiedPct, 50);
  assert.equal(s.responseRatePct, 50);
  assert.deepEqual(s.distribution.map((d) => d.count), [1, 1, 0, 1, 1]);
});

test("summarize: điểm phụ chỉ tính trên người có chấm; theo bác sĩ có cờ reliable", () => {
  const s = fb.summarize([
    row(1, { doctorId: 1, waitRating: 4, doctorRating: 5 }),
    row(2, { doctorId: 1, waitRating: null, doctorRating: 3 }),
    row(3, { doctorId: 2, rating: 2 }),
  ]);
  assert.equal(s.avgWaitRating, 4);
  assert.equal(s.avgDoctorRating, 4);
  const d1 = s.byDoctor.find((d) => d.doctorId === 1);
  assert.equal(d1.n, 2);
  assert.equal(d1.reliable, false); // < 3 đánh giá
  assert.equal(s.byDoctor[0].doctorId, 1); // nhiều đánh giá nhất đứng đầu
});

test("summarize: điểm theo thời gian chờ thực tế; ca không đo được thời gian chờ bị bỏ qua ở nhóm này", () => {
  const s = fb.summarize([
    row(1, { rating: 5, actualWaitMin: 3 }), row(2, { rating: 4, actualWaitMin: 10 }),
    row(3, { rating: 2, actualWaitMin: 45 }), row(4, { rating: 5, actualWaitMin: null }),
  ]);
  const by = Object.fromEntries(s.byWait.map((b) => [b.key, b]));
  assert.equal(by["<=10"].n, 1); // 3'; đúng 10' thuộc nhóm 10–20
  assert.equal(by["10-20"].n, 1);
  assert.equal(by[">40"].avgRating, 2);
  assert.equal(by["20-40"].avgRating, null);
});

test("summarize: đếm đánh giá mô phỏng (comment bắt đầu [mô phỏng])", () => {
  const s = fb.summarize([row(1, { comment: "[mô phỏng]" }), row(2, { comment: "[mô phỏng] Tốt" }), row(3, { comment: "Thật" }), row(4)]);
  assert.equal(s.simulated, 2);
});

test("summarize: góp ý mới nhất trước, bỏ góp ý trống; tập rỗng không lỗi", () => {
  const s = fb.summarize([row(1, { comment: "cũ" }), row(2), row(3, { comment: "mới" })]);
  assert.deepEqual(s.comments.map((c) => c.comment), ["mới", "cũ"]);
  const e = fb.summarize([]);
  assert.equal(e.n, 0);
  assert.equal(e.avgRating, null);
  assert.equal(e.satisfiedPct, null);
  assert.equal(e.responseRatePct, null);
});

/* ------------------------------ DB ------------------------------ */
test("DB: submit + pending + summary trên dữ liệu thật (dọn sau khi chạy)", dbOpt, async () => {
  const db = require("../src/models/index");
  const q = (sql, r) => db.sequelize.query(sql, { replacements: r, type: db.Sequelize.QueryTypes.SELECT });
  const [cand] = await q(
    `SELECT v.id, a.booked_by_user_id AS owner FROM visits v JOIN appointments a ON a.id = v.appointment_id
      WHERE v.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM visit_feedback f WHERE f.visit_id = v.id) LIMIT 1`
  );
  if (!cand) return; // DB chưa có lượt khám đặt lịch đã xong: không có gì để thử
  const visitId = Number(cand.id); const owner = Number(cand.owner);
  try {
    const stranger = owner + 99999;
    await assert.rejects(() => fb.submit({ userId: stranger, visitId, rating: 5 }), (e) => e.code === "NOT_OWNER");
    const pending = await fb.listPending({ userId: owner, days: 3650 });
    assert.ok(pending.some((p) => p.visitId === visitId));
    const ok = await fb.submit({ userId: owner, visitId, rating: 4, waitRating: 3, comment: "  tạm ổn  " });
    assert.equal(ok.comment, "tạm ổn");
    await assert.rejects(() => fb.submit({ userId: owner, visitId, rating: 5 }), (e) => e.code === "ALREADY");
    assert.ok(!(await fb.listPending({ userId: owner, days: 3650 })).some((p) => p.visitId === visitId));
    const s = await fb.getSummary({ from: "2020-01-01", to: "2020-03-01" });
    assert.equal(typeof s.n, "number");
    const [v] = await q("SELECT DATE_FORMAT(visit_date, '%Y-%m-%d') d FROM visits WHERE id = ?", [visitId]);
    const wide = await fb.getSummary({ from: v.d, to: v.d });
    assert.ok(wide.n >= 1);
  } finally {
    await db.VisitFeedback.destroy({ where: { visitId } });
  }
});

test("DB: không đánh giá được lượt khám chưa hoàn thành", dbOpt, async () => {
  const db = require("../src/models/index");
  const [v] = await db.sequelize.query(
    `SELECT v.id, a.booked_by_user_id AS owner FROM visits v JOIN appointments a ON a.id = v.appointment_id WHERE v.status <> 'COMPLETED' LIMIT 1`,
    { type: db.Sequelize.QueryTypes.SELECT }
  );
  if (!v) return;
  await assert.rejects(() => fb.submit({ userId: Number(v.owner), visitId: Number(v.id), rating: 5 }), (e) => e.code === "NOT_COMPLETED");
});

test("DB: mời đánh giá khi khám xong — một lần duy nhất, bỏ qua vãng lai/đã đánh giá/chưa xong", dbOpt, async () => {
  const db = require("../src/models/index");
  const q = (sql, r) => db.sequelize.query(sql, { replacements: r, type: db.Sequelize.QueryTypes.SELECT });
  const [cand] = await q(
    `SELECT v.id, a.booked_by_user_id AS owner FROM visits v JOIN appointments a ON a.id = v.appointment_id
      WHERE v.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM visit_feedback f WHERE f.visit_id = v.id) LIMIT 1`
  );
  if (!cand) return;
  const visitId = Number(cand.id);
  const key = `feedback-invite:${visitId}`;
  try {
    await db.Notification.destroy({ where: { dedupeKey: key } });
    assert.deepEqual(await fb.inviteAfterVisit(visitId), { sent: true });
    const n = await db.Notification.findOne({ where: { dedupeKey: key }, raw: true });
    assert.equal(n.type, "FEEDBACK_INVITE");
    assert.equal(Number(n.userId), Number(cand.owner));
    assert.deepEqual(await fb.inviteAfterVisit(visitId), { sent: false, reason: "DUPLICATE" });
    await db.VisitFeedback.create({ visitId, userId: cand.owner, doctorId: (await q("SELECT doctor_id d FROM visits WHERE id = ?", [visitId]))[0].d, rating: 5 });
    await db.Notification.destroy({ where: { dedupeKey: key } });
    assert.deepEqual(await fb.inviteAfterVisit(visitId), { sent: false, reason: "ALREADY" });
    assert.deepEqual(await fb.inviteAfterVisit(0), { sent: false, reason: "NO_OWNER" });
    const [open] = await q("SELECT v.id FROM visits v JOIN appointments a ON a.id = v.appointment_id WHERE v.status <> 'COMPLETED' LIMIT 1");
    if (open) assert.equal((await fb.inviteAfterVisit(open.id)).reason, "NOT_COMPLETED");
    const [walk] = await q("SELECT id FROM visits WHERE appointment_id IS NULL AND status = 'COMPLETED' LIMIT 1");
    if (walk) assert.equal((await fb.inviteAfterVisit(walk.id)).reason, "NO_OWNER");
  } finally {
    await db.VisitFeedback.destroy({ where: { visitId } });
    await db.Notification.destroy({ where: { dedupeKey: key } });
  }
});
