/**
 * Đánh giá sau khám qua HTTP thật: đúng middleware xác thực/phân quyền (accessControl) + controller.
 * Cần DB (RUN_DB_TESTS=1). Đánh giá tạo ra được xoá sau khi chạy.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");

const enabled = process.env.RUN_DB_TESTS === "1";
after(async () => { if (enabled) await require("../src/models/index").sequelize.close(); });

test("HTTP: gửi/nhắc/tổng hợp đánh giá đúng quyền", { skip: !enabled }, async () => {
  const db = require("../src/models/index");
  const JWT = require("../src/middleware/JWTaction");
  const { buildTokenPayload } = require("../src/services/tokenService");
  const { accessControl } = require("../src/middleware/accessControl");
  const ctl = require("../src/controllers/feedbackController");
  const q = (sql, r) => db.sequelize.query(sql, { replacements: r, type: db.Sequelize.QueryTypes.SELECT });

  const [cand] = await q(
    `SELECT v.id, a.booked_by_user_id AS owner FROM visits v JOIN appointments a ON a.id = v.appointment_id
      WHERE v.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM visit_feedback f WHERE f.visit_id = v.id) LIMIT 1`
  );
  if (!cand) return;
  const visitId = Number(cand.id);
  const owner = await db.User.findOne({ where: { id: cand.owner }, raw: true });
  const admin = await db.User.findOne({ where: { roleId: "R1" }, raw: true });
  if (!owner || !admin || Number(owner.id) === Number(admin.id)) return;
  const tok = (u) => `Bearer ${JWT.createJWT(buildTokenPayload(u))}`;

  const app = express();
  app.use(express.json());
  app.use(accessControl);
  app.post("/api/feedback", ctl.submit);
  app.get("/api/feedback/pending", ctl.pending);
  app.get("/api/feedback/summary", ctl.summary);

  try {
    assert.equal((await request(app).post("/api/feedback").send({ visitId, rating: 5 })).status, 401); // chưa đăng nhập

    const bad = await request(app).post("/api/feedback").set("Authorization", tok(owner)).send({ visitId, rating: 9 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.reason, "BAD_REQUEST");

    const stranger = await request(app).post("/api/feedback").set("Authorization", tok(admin)).send({ visitId, rating: 5 });
    assert.equal(stranger.status, 403);
    assert.equal(stranger.body.reason, "NOT_OWNER");

    const pend = await request(app).get("/api/feedback/pending").set("Authorization", tok(owner));
    assert.equal(pend.status, 200);
    assert.ok(Array.isArray(pend.body.data));

    const ok = await request(app).post("/api/feedback").set("Authorization", tok(owner)).send({ visitId, rating: 4, doctorRating: 5, comment: "Bác sĩ tận tình" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.rating, 4);

    const dup = await request(app).post("/api/feedback").set("Authorization", tok(owner)).send({ visitId, rating: 1 });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.reason, "ALREADY");

    // Bệnh nhân không có analytics:read; quản trị viên thì có
    assert.equal((await request(app).get("/api/feedback/summary").set("Authorization", tok(owner))).status, 403);
    const [v] = await q("SELECT DATE_FORMAT(visit_date, '%Y-%m-%d') d FROM visits WHERE id = ?", [visitId]);
    const sum = await request(app).get(`/api/feedback/summary?from=${v.d}&to=${v.d}`).set("Authorization", tok(admin));
    assert.equal(sum.status, 200);
    assert.ok(sum.body.data.n >= 1);
    assert.ok(sum.body.data.comments.some((c) => c.comment === "Bác sĩ tận tình"));
    assert.equal((await request(app).get("/api/feedback/summary?from=2020-01-01&to=2026-12-31").set("Authorization", tok(admin))).status, 400); // quá 92 ngày
  } finally {
    await db.VisitFeedback.destroy({ where: { visitId } });
  }
});
