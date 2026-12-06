/**
 * Test dời lịch + chặn huỷ lịch đã check-in.
 *  - Phần thuần (chính sách): luôn chạy.
 *  - Phần DB (RUN_DB_TESTS=1): dời lịch thật trên slot ở ngày xa trong tương lai; mọi dữ liệu được dọn sau khi chạy.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");
const booking = require("../src/services/bookingService");

const enabled = process.env.RUN_DB_TESTS === "1";
const dbOpt = { skip: !enabled };
after(async () => { if (enabled) await require("../src/models/index").sequelize.close(); });

const H = 3600 * 1000;
const NOW = Date.UTC(2031, 5, 10, 0, 0, 0);

/* ------------------------------ chính sách (thuần) ------------------------------ */
test("changePolicy: lịch đã xác nhận, còn xa giờ khám => huỷ và dời được", () => {
  const p = booking.changePolicy({ status: "CONFIRMED", rescheduleCount: 0 }, { startMs: NOW + 24 * H, nowMs: NOW });
  assert.deepEqual([p.canCancel, p.canReschedule, p.reason, p.rescheduleReason], [true, true, null, null]);
});

test("changePolicy: chưa xác nhận email => huỷ được nhưng chưa dời được", () => {
  const p = booking.changePolicy({ status: "HELD" }, { startMs: NOW + 24 * H, nowMs: NOW });
  assert.equal(p.canCancel, true);
  assert.equal(p.rescheduleReason, "NOT_CONFIRMED");
});

test("changePolicy: đã check-in => không huỷ/dời (huỷ vé thay vào đó)", () => {
  const p = booking.changePolicy({ status: "CONFIRMED" }, { hasActiveVisit: true, hasVisit: true, startMs: NOW + 24 * H, nowMs: NOW });
  assert.deepEqual([p.canCancel, p.reason, p.canReschedule, p.rescheduleReason], [false, "CHECKED_IN", false, "CHECKED_IN"]);
});

test("changePolicy: sát giờ khám => không dời được; nhân viên (staff) thì được", () => {
  const near = { startMs: NOW + 1 * H, nowMs: NOW };
  assert.equal(booking.changePolicy({ status: "CONFIRMED" }, near).rescheduleReason, "TOO_LATE");
  assert.equal(booking.changePolicy({ status: "CONFIRMED" }, { ...near, staff: true }).canReschedule, true);
  assert.equal(booking.changePolicy({ status: "CONFIRMED" }, { startMs: NOW + booking.RESCHEDULE_MIN_HOURS * H, nowMs: NOW }).canReschedule, true); // đúng ngưỡng vẫn được
});

test("changePolicy: hết lượt dời; lịch đã kết thúc không huỷ/dời được", () => {
  assert.equal(booking.changePolicy({ status: "CONFIRMED", rescheduleCount: booking.MAX_RESCHEDULES }, { startMs: NOW + 24 * H, nowMs: NOW }).rescheduleReason, "LIMIT_REACHED");
  for (const status of ["CANCELLED", "EXPIRED", "FULFILLED", "NO_SHOW"]) {
    const p = booking.changePolicy({ status }, { startMs: NOW + 24 * H, nowMs: NOW });
    assert.deepEqual([p.canCancel, p.canReschedule], [false, false], status);
  }
});

/* ------------------------------ DB ------------------------------ */
const futureDate = (n) => new Date(Date.now() + n * 24 * 3600 * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });

const setup = async (offset) => {
  const db = require("../src/models/index");
  const { dateToMs } = require("../src/utils/dateKey");
  const doctor = await db.User.findOne({ where: { roleId: "R2" }, attributes: ["id"], raw: true });
  assert.ok(doctor, "cần ít nhất 1 bác sĩ trong DB");
  const day = futureDate(offset);
  const day2 = futureDate(offset + 1);
  const mkSlot = (workDate, timeType, capacity = 3) => db.Schedule.create({ doctorId: doctor.id, workDate, timeType, maxNumber: capacity });
  const book = async (tag, workDate, timeType, confirm = true) => {
    const r = await booking.createBooking({
      email: `rstest-${Date.now()}-${tag}@example.com`, doctorId: doctor.id, date: dateToMs(workDate), timeType,
      fullName: `Rs User${tag}`, selectedGender: "M", address: "x", phoneNumber: "0900000000",
    });
    assert.equal(r.errCode, 0, r.errMessage);
    if (confirm) await db.Appointment.update({ status: "CONFIRMED", holdExpiresAt: null }, { where: { id: r.booking.id } });
    return { id: r.booking.id, userId: r.booking.patientId };
  };
  const actorOf = (userId, extra = []) => ({ id: userId, permissions: new Set(["booking:cancel:own", ...extra]) });
  const cleanup = async () => {
    const users = await db.User.findAll({ where: { email: { [db.Sequelize.Op.like]: "rstest-%" } }, attributes: ["id"], raw: true, paranoid: false });
    const ids = users.map((u) => u.id);
    if (ids.length) {
      const bk = await db.Appointment.findAll({ where: { bookedByUserId: ids }, attributes: ["id"], raw: true });
      if (bk.length) {
        const vs = await db.Visit.findAll({ where: { bookingId: bk.map((b) => b.id) }, attributes: ["id", "roomId"], raw: true });
        if (vs.length) {
          await db.QueueEvent.destroy({ where: { ticketId: vs.map((v) => v.id) } });
          await db.Visit.destroy({ where: { id: vs.map((v) => v.id) } });
          await db.Room.destroy({ where: { id: [...new Set(vs.map((v) => v.roomId))] } });
        }
      }
      await db.Appointment.destroy({ where: { bookedByUserId: ids } });
      await db.User.destroy({ where: { id: ids }, force: true });
      await require("../src/utils/devPurge").dropOrphanPatients(db);
    }
    await db.Schedule.destroy({ where: { doctorId: doctor.id, workDate: [day, day2] } });
  };
  return { db, doctor, day, day2, mkSlot, book, actorOf, cleanup };
};

test("DB: dời sang khung giờ khác — slot cũ nhả chỗ, slot mới nhận chỗ, có nhật ký và đếm số lần", dbOpt, async () => {
  const s = await setup(601);
  try {
    await s.mkSlot(s.day, "T1", 1); await s.mkSlot(s.day, "T2", 1);
    const b = await s.book("a", s.day, "T1");
    const r = await booking.rescheduleBookingById(b.id, { actor: s.actorOf(b.userId), date: s.day, timeType: "T2" });
    assert.equal(r.errCode, 0, r.errMessage);
    assert.equal(r.rescheduleCount, 1);
    const row = await s.db.Appointment.findOne({ where: { id: b.id }, raw: true });
    assert.equal(row.time_code || row.timeType, "T2");
    assert.equal(row.reschedule_count ?? row.rescheduleCount, 1);
    assert.equal((await booking.refreshSlot({ doctorId: s.doctor.id, workDate: s.day, timeType: "T1" })).occupied, 0);
    assert.equal((await booking.refreshSlot({ doctorId: s.doctor.id, workDate: s.day, timeType: "T2" })).occupied, 1);
    const log = await s.db.AppointmentReschedule.findAll({ where: { appointmentId: b.id }, raw: true });
    assert.equal(log.length, 1);
    assert.equal(log[0].toTime, "T2");
    assert.equal(log[0].byUserId, b.userId);
  } finally { await s.cleanup(); }
});

test("DB: slot mới đã đầy / đã đóng / không tồn tại => từ chối, lịch cũ giữ nguyên", dbOpt, async () => {
  const s = await setup(603);
  try {
    await s.mkSlot(s.day, "T1", 2); await s.mkSlot(s.day, "T2", 1); await s.mkSlot(s.day, "T3", 1);
    const a = await s.book("a", s.day, "T1");
    await s.book("b", s.day, "T2"); // lấp đầy T2
    assert.equal((await booking.rescheduleBookingById(a.id, { actor: s.actorOf(a.userId), date: s.day, timeType: "T2" })).errCode, 4);
    await s.db.Schedule.update({ isClosed: true }, { where: { doctorId: s.doctor.id, workDate: s.day, timeType: "T3" } });
    assert.equal((await booking.rescheduleBookingById(a.id, { actor: s.actorOf(a.userId), date: s.day, timeType: "T3" })).errCode, 4);
    assert.equal((await booking.rescheduleBookingById(a.id, { actor: s.actorOf(a.userId), date: s.day, timeType: "T7" })).errCode, 11);
    const row = await s.db.Appointment.findOne({ where: { id: a.id }, raw: true });
    assert.equal(row.timeType || row.time_code, "T1");
    assert.equal(Number(row.rescheduleCount ?? row.reschedule_count), 0);
    assert.equal(await s.db.AppointmentReschedule.count({ where: { appointmentId: a.id } }), 0);
  } finally { await s.cleanup(); }
});

test("DB: người khác không dời được; chưa xác nhận không dời được; trùng giờ lịch khác của mình bị chặn; ngày đã qua bị chặn", dbOpt, async () => {
  const s = await setup(605);
  try {
    await s.mkSlot(s.day, "T1"); await s.mkSlot(s.day, "T2"); await s.mkSlot(s.day2, "T1");
    const a = await s.book("a", s.day, "T1");
    const other = await s.book("o", s.day, "T2");
    const call = (id, actor, date, tt) => booking.rescheduleBookingById(id, { actor, date, timeType: tt });
    assert.equal((await call(a.id, s.actorOf(other.userId), s.day, "T2")).errCode, 403);
    assert.equal((await call(a.id, { id: a.userId, permissions: new Set() }, s.day, "T2")).errCode, 403);
    assert.equal((await call(a.id, s.actorOf(a.userId), s.day, "T1")).errCode, 1); // trùng chính nó
    assert.equal((await call(a.id, s.actorOf(a.userId), futureDate(-1), "T2")).errCode, 6);
    assert.equal((await call(a.id, s.actorOf(a.userId), undefined, "T2")).errCode, 1);
    const held = await s.book("h", s.day2, "T1", false);
    const r = await call(held.id, s.actorOf(held.userId), s.day2, "T2");
    assert.equal(r.errCode, 3);
    assert.equal(r.reason, "NOT_CONFIRMED");
    // Cùng một bệnh nhân đã có lịch ở khung giờ đích (bác sĩ khác không áp dụng: dời chỉ trong cùng bác sĩ)
    await s.db.Appointment.update({ bookedByUserId: a.userId }, { where: { id: other.id } });
    assert.equal((await call(a.id, s.actorOf(a.userId), s.day, "T2")).errCode, 5);
  } finally { await s.cleanup(); }
});

test("DB: dời quá số lần cho phép => LIMIT_REACHED; nhân viên có booking:cancel:any dời giúp được", dbOpt, async () => {
  const s = await setup(607);
  try {
    for (const tt of ["T1", "T2", "T3", "T4"]) await s.mkSlot(s.day, tt);
    const a = await s.book("a", s.day, "T1");
    const actor = s.actorOf(a.userId);
    const seq = ["T2", "T3", "T4"];
    for (let i = 0; i < booking.MAX_RESCHEDULES; i++) assert.equal((await booking.rescheduleBookingById(a.id, { actor, date: s.day, timeType: seq[i] })).errCode, 0);
    const over = await booking.rescheduleBookingById(a.id, { actor, date: s.day, timeType: "T1" });
    assert.equal(over.errCode, 3);
    assert.equal(over.reason, "LIMIT_REACHED");
    const b = await s.book("b", s.day, "T1");
    const admin = await s.db.User.findOne({ where: { roleId: "R1" }, attributes: ["id"], raw: true });
    const staff = { id: admin.id, permissions: new Set(["booking:cancel:any"]) };
    assert.equal((await booking.rescheduleBookingById(b.id, { actor: staff, date: s.day, timeType: "T2" })).errCode, 0);
  } finally { await s.cleanup(); }
});

test("DB: đã check-in (có vé đang chờ) thì huỷ lịch bị chặn, không để lại vé mồ côi; hệ thống (force) vẫn huỷ được", dbOpt, async () => {
  const s = await setup(609);
  try {
    await s.mkSlot(s.day, "T1");
    const a = await s.book("a", s.day, "T1");
    const prof = await s.db.Appointment.findOne({ where: { id: a.id }, attributes: ["patientId"], raw: true });
    const room = await s.db.Room.create({ code: `RS${Date.now() % 100000}`, name: "Phòng test dời lịch", floor: "9", isActive: true });
    await s.db.Visit.create({
      bookingId: a.id, patientProfileId: prof.patientId, roomId: room.id, doctorId: s.doctor.id, ticketDate: s.day, shift: "MORNING",
      seq: 1, displayNo: "RS-001", source: "APPOINTMENT", priority: "NORMAL", status: "WAITING", checkInAt: new Date(), callCount: 0, postponedCount: 0, sortAt: new Date(),
    });
    const r = await booking.cancelBookingById(a.id, { actor: s.actorOf(a.userId) });
    assert.equal(r.errCode, 10);
    assert.equal(r.reason, "CHECKED_IN");
    assert.equal((await s.db.Appointment.findOne({ where: { id: a.id }, raw: true })).status, "CONFIRMED");
    assert.equal((await booking.rescheduleBookingById(a.id, { actor: s.actorOf(a.userId), date: s.day, timeType: "T2" })).errCode, 3);
    assert.equal((await booking.cancelBookingById(a.id, { force: true, reason: "NO_SHOW" })).errCode, 0);
  } finally { await s.cleanup(); }
});

test("DB: huỷ lịch bình thường vẫn nhả chỗ (không bị chính sách mới làm hỏng)", dbOpt, async () => {
  const s = await setup(611);
  try {
    await s.mkSlot(s.day, "T1", 1);
    const a = await s.book("a", s.day, "T1");
    assert.equal((await booking.cancelBookingById(a.id, { actor: s.actorOf(a.userId) })).errCode, 0);
    assert.equal((await booking.refreshSlot({ doctorId: s.doctor.id, workDate: s.day, timeType: "T1" })).occupied, 0);
  } finally { await s.cleanup(); }
});
