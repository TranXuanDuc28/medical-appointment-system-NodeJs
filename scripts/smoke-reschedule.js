/**
 * Smoke test HTTP dời/huỷ lịch hẹn bằng router THẬT của ứng dụng (đủ middleware xác thực + phân quyền) trên DB trong .env.
 *   node scripts/smoke-reschedule.js
 * Tạo dữ liệu thử (email "rssmoke-*", slot ở ngày xa trong tương lai) và dọn sạch sau khi chạy.
 */
require("dotenv").config({ quiet: true });
const path = require("path");
require("@babel/register")({
  cwd: path.join(__dirname, ".."),
  only: [(p) => p.startsWith(path.join(__dirname, "..", "src"))],
  presets: ["@babel/preset-env"],
});
const express = require("express");
const request = require("supertest");
const cookieParser = require("cookie-parser");
const db = require("../src/models");
const JWT = require("../src/middleware/JWTaction");
const { buildTokenPayload } = require("../src/services/tokenService");
const { accessControl } = require("../src/middleware/accessControl");
const webMod = require("../src/route/web");
const initWebRoutes = webMod.default || webMod;
const booking = require("../src/services/bookingService");
const { dateToMs } = require("../src/utils/dateKey");

let pass = 0;
const fails = [];
const ok = (cond, name, extra) => { if (cond) pass++; else { fails.push(name); console.log("  ✗", name, extra === undefined ? "" : JSON.stringify(extra)); } };
const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });

(async () => {
  const doctor = await db.User.findOne({ where: { roleId: "R2" }, attributes: ["id"], raw: true });
  const workDate = day(621);
  const created = [];
  try {
    await db.Schedule.create({ doctorId: doctor.id, workDate, timeType: "T1", maxNumber: 3 });
    await db.Schedule.create({ doctorId: doctor.id, workDate, timeType: "T2", maxNumber: 3 });
    const book = async (tag) => {
      const r = await booking.createBooking({
        email: `rssmoke-${Date.now()}-${tag}@example.com`, doctorId: doctor.id, date: dateToMs(workDate), timeType: "T1",
        fullName: `Smoke ${tag}`, selectedGender: "M", address: "x", phoneNumber: "0900000000",
      });
      await db.Appointment.update({ status: "CONFIRMED", holdExpiresAt: null }, { where: { id: r.booking.id } });
      created.push(r.booking.patientId);
      return { id: r.booking.id, userId: r.booking.patientId };
    };
    const a = await book("a");
    const o = await book("o");
    const tok = async (id) => `Bearer ${JWT.createJWT(buildTokenPayload(await db.User.findOne({ where: { id }, raw: true })))}`;

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(accessControl);
    initWebRoutes(app);
    const body = { bookingId: a.id, date: dateToMs(workDate), timeType: "T2" };

    ok((await request(app).post("/api/reschedule-appointment").send(body)).status === 401, "không token => 401");
    ok((await request(app).post("/api/reschedule-appointment").set("Authorization", await tok(o.userId)).send(body)).status === 403, "người khác => 403");

    const list = async (id) => (await request(app).get(`/api/get-patient-appointments?patientId=${id}`).set("Authorization", await tok(id))).body;
    const before = (await list(a.userId)).data.find((x) => String(x.id) === String(a.id));
    ok(before && before.canCancel === true && before.canReschedule === true, "danh sách: còn huỷ/dời được", before);
    ok(before && before.timeCode === "T1" && before.rescheduleCount === 0 && before.maxReschedules === booking.MAX_RESCHEDULES, "danh sách: timeCode/số lần dời", before);

    const res = await request(app).post("/api/reschedule-appointment").set("Authorization", await tok(a.userId)).send(body);
    ok(res.status === 200 && res.body.errCode === 0, "chủ lịch dời thành công", res.body);
    const after = (await list(a.userId)).data.find((x) => String(x.id) === String(a.id));
    ok(after && after.timeCode === "T2" && after.rescheduleCount === 1, "danh sách sau khi dời", after);

    const cancel = await request(app).post("/api/cancel-appointment").set("Authorization", await tok(a.userId)).send({ bookingId: a.id });
    ok(cancel.status === 200 && cancel.body.errCode === 0, "chủ lịch huỷ thành công", cancel.body);
    const cancelled = (await list(a.userId)).data.find((x) => String(x.id) === String(a.id));
    ok(cancelled && cancelled.canCancel === false && cancelled.canReschedule === false, "đã huỷ => hết huỷ/dời", cancelled);
    const again = await request(app).post("/api/reschedule-appointment").set("Authorization", await tok(a.userId)).send({ ...body, timeType: "T1" });
    ok(again.body.errCode === 3, "lịch đã huỷ không dời được", again.body);
  } finally {
    const users = await db.User.findAll({ where: { email: { [db.Sequelize.Op.like]: "rssmoke-%" } }, attributes: ["id"], raw: true, paranoid: false });
    const ids = users.map((u) => u.id);
    if (ids.length) {
      await db.Appointment.destroy({ where: { bookedByUserId: ids } });
      await db.User.destroy({ where: { id: ids }, force: true });
      await require("../src/utils/devPurge").dropOrphanPatients(db);
    }
    await db.Schedule.destroy({ where: { doctorId: doctor.id, workDate } });
    await db.sequelize.close();
  }
  console.log(fails.length ? `❌ ${fails.length} lỗi / ${pass + fails.length}` : `✅ ${pass} kiểm tra đạt`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
