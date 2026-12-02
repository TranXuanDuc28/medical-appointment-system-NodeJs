/**
 * Test tích hợp (MySQL thật, mặc định BỎ QUA): cửa sổ tự check-in của bệnh nhân.
 * Chạy:  RUN_DB_TESTS=1 npm test
 * Bệnh nhân tự check-in sớm hơn SELF_CHECKIN_EARLY_MIN (mặc định 60) phút trước giờ hẹn -> TOO_EARLY; lễ tân thì được.
 * Đồng hồ được giả lập (mock Date) quanh giờ bắt đầu của một khung giờ nên test chạy được vào bất kỳ giờ nào trong ngày.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");

delete process.env.SELF_CHECKIN_EARLY_MIN; // dùng mặc định 60 phút
const enabled = process.env.RUN_DB_TESTS === "1";
const opt = { skip: !enabled };

after(async () => {
  if (enabled) await require("../src/models/index").sequelize.close();
});

test("tự check-in quá sớm bị chặn (TOO_EARLY), trong cửa sổ thì được, lễ tân tại quầy luôn được", opt, async (t) => {
  const db = require("../src/models/index");
  const queue = require("../src/services/queue/queueService");
  const bookingService = require("../src/services/bookingService");
  const { DEFAULT_ROLE_PERMISSIONS } = require("../src/config/permissions");
  const { todayDate, dateToMs } = require("../src/utils/dateKey");
  const today = todayDate();

  // Một khung giờ bất kỳ có cấu hình giờ bắt đầu (từ 07:00 trở đi để mốc "trước 3 giờ" vẫn trong cùng ngày)
  const rows = await db.AllCode.findAll({ where: { type: "TIME" }, attributes: ["keyMap", "meta"], raw: true });
  const slot = rows
    .map((r) => ({ code: r.keyMap, meta: typeof r.meta === "string" ? JSON.parse(r.meta) : r.meta }))
    .find((x) => x.meta && x.meta.start && x.meta.start >= "07:00");
  assert.ok(slot, "cần khung giờ có meta.start");
  const slotStart = new Date(`${today}T${slot.meta.start}:00+07:00`).getTime();
  const base = await db.DoctorProfile.findOne({ attributes: ["clinicId", "specialtyId", "priceId", "provinceId", "paymentId"], raw: true, order: [["doctorId", "ASC"]] });
  assert.ok(base);
  const created = { users: [], rooms: [], schedules: [] };
  try {
    const doc = await db.User.create({ email: `qtest-scdoc-${Date.now()}@example.com`, firstName: "BS", lastName: "SC", roleId: "R2", isActive: true, tokenVersion: 0 });
    created.users.push(doc.id);
    await db.DoctorProfile.create({ doctorId: doc.id, clinicId: base.clinicId, specialtyId: base.specialtyId, priceId: base.priceId, provinceId: base.provinceId, paymentId: base.paymentId });
    const room = await db.Room.create({ clinicId: base.clinicId, specialtyId: base.specialtyId, code: `QS${Date.now() % 100000}`, name: "Phòng test cửa sổ", isActive: true });
    created.rooms.push(room.id);
    const sch = await db.Schedule.create({ doctorId: doc.id, workDate: today, timeType: slot.code, maxNumber: 5, currentNumber: 0, status: "available", roomId: room.id });
    created.schedules.push(sch.id);
    const staffUser = await db.User.create({ email: `qtest-scstaff-${Date.now()}@example.com`, firstName: "Q", lastName: "staff", roleId: "R5", isActive: true, tokenVersion: 0 });
    created.users.push(staffUser.id);
    const receptionist = { id: Number(staffUser.id), permissions: new Set(DEFAULT_ROLE_PERMISSIONS.R5) };

    const mkBooking = async (tag) => {
      const r = await bookingService.createBooking({
        email: `qtest-sc${tag}-${Date.now()}@example.com`, doctorId: Number(doc.id), date: dateToMs(today), timeType: slot.code,
        fullName: `Test ${tag}`, selectedGender: "M", address: "x", phoneNumber: "0900000000",
      });
      assert.equal(r.errCode, 0, r.errMessage);
      created.users.push(r.booking.patientId);
      assert.equal((await bookingService.verifyBooking({ token: r.booking.token, doctorId: Number(doc.id) })).errCode, 0);
      return { bookingId: r.booking.id, patient: { id: Number(r.booking.patientId), permissions: new Set(DEFAULT_ROLE_PERMISSIONS.R3) } };
    };
    const home = await mkBooking("home");
    const counter = await mkBooking("counter");
    const at = (minBeforeSlot) => t.mock.timers.enable({ apis: ["Date"], now: slotStart - minBeforeSlot * 60 * 1000 });

    // 3 giờ trước giờ hẹn: bệnh nhân ở nhà tự check-in bị chặn, kèm giờ được phép, không tạo vé
    at(180);
    await assert.rejects(queue.checkIn({ bookingId: home.bookingId, actor: home.patient }), (e) => {
      assert.equal(e.name, "QueueError");
      assert.equal(e.code, "TOO_EARLY");
      assert.equal(e.status, 409);
      assert.match(e.message, /\d{2}:\d{2}/, "thông báo nêu giờ được phép check-in");
      return true;
    });
    assert.equal(await db.Visit.count({ where: { bookingId: home.bookingId } }), 0, "bị chặn thì không được tạo vé");
    // Cùng lúc đó lễ tân check-in tại quầy: không giới hạn
    const viaStaff = await queue.checkIn({ bookingId: counter.bookingId, actor: receptionist });
    assert.equal(viaStaff.status, "WAITING");
    assert.equal(viaStaff.booking.id, Number(counter.bookingId));
    t.mock.timers.reset();

    // Sát mốc (61 phút trước): vẫn chặn; đúng mốc 60 phút: được
    at(61);
    await assert.rejects(queue.checkIn({ bookingId: home.bookingId, actor: home.patient }), (e) => e.code === "TOO_EARLY");
    t.mock.timers.reset();
    at(60);
    const ok60 = await queue.checkIn({ bookingId: home.bookingId, actor: home.patient });
    assert.equal(ok60.status, "WAITING", "đúng mốc 60 phút thì tự check-in được");
    t.mock.timers.reset();
  } finally {
    const uids = created.users;
    const bookings = uids.length ? await db.Appointment.findAll({ where: { bookedByUserId: uids }, attributes: ["id"], raw: true }) : [];
    const tickets = await db.Visit.findAll({ where: { roomId: created.rooms }, attributes: ["id"], raw: true });
    if (tickets.length) await db.QueueEvent.destroy({ where: { ticketId: tickets.map((x) => x.id) } });
    await require("../src/utils/devPurge").dropInvoicesOfVisits(db, { roomId: created.rooms });
    await db.Visit.destroy({ where: { roomId: created.rooms } });
    if (bookings.length) await db.Appointment.destroy({ where: { id: bookings.map((b) => b.id) } });
    if (created.schedules.length) await db.Schedule.destroy({ where: { id: created.schedules } });
    await db.Room.destroy({ where: { id: created.rooms } });
    if (uids.length) {
      await db.User.destroy({ where: { id: uids }, force: true });
      await require("../src/utils/devPurge").dropOrphanPatients(db);
    }
  }
});
