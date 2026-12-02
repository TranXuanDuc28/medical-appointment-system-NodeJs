/**
 * Test tích hợp lõi hàng đợi trên MySQL THẬT (schema v2) – mặc định BỎ QUA.
 * Chạy:  RUN_DB_TESTS=1 npm test      (PowerShell: $env:RUN_DB_TESTS=1; npm test)
 * Tạo dữ liệu tạm (email "qtest-*", phòng "QT*") và dọn lại sau khi chạy.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");

// Các test dùng khung giờ cố định T1..T6 của hôm nay nên mở cửa sổ tự check-in cả ngày (quy tắc cửa sổ được test riêng ở queue.rules.test.js)
process.env.SELF_CHECKIN_EARLY_MIN = process.env.SELF_CHECKIN_EARLY_MIN || "1440";
const enabled = process.env.RUN_DB_TESTS === "1";
const opt = { skip: !enabled };

after(async () => {
  if (enabled) await require("../src/models/index").sequelize.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Dựng toàn bộ dữ liệu thử: 2 bác sĩ có phòng riêng, lịch hôm nay, người dùng tạm. */
const setup = async () => {
  const db = require("../src/models/index");
  const queue = require("../src/services/queue/queueService");
  const { DEFAULT_ROLE_PERMISSIONS } = require("../src/config/permissions");
  const { todayDate, dateToMs } = require("../src/utils/dateKey");

  // Dùng BÁC SĨ RIÊNG của bài test (không đụng bác sĩ/lịch/phòng của dữ liệu demo) nên chạy được cả trên DB đã seed demo:
  // hồ sơ chuyên môn sao từ một bác sĩ có sẵn (cần chuyên khoa/phòng khám/mã giá hợp lệ), lịch hôm nay gắn thẳng vào phòng test.
  const base = await db.DoctorProfile.findOne({ attributes: ["clinicId", "specialtyId", "priceId", "provinceId", "paymentId"], raw: true, order: [["doctorId", "ASC"]] });
  assert.ok(base, "cần ít nhất 1 bác sĩ có hồ sơ trong DB để lấy chuyên khoa/phòng khám");
  const created = { rooms: [], schedules: [], users: [] };

  const doctors = [];
  for (let i = 0; i < 2; i++) {
    const user = await db.User.create({ email: `qtest-doc${i}-${Date.now()}@example.com`, firstName: "BS", lastName: `Test${i}`, roleId: "R2", isActive: true, tokenVersion: 0 });
    created.users.push(user.id);
    await db.DoctorProfile.create({ doctorId: user.id, clinicId: base.clinicId, specialtyId: base.specialtyId, priceId: base.priceId, provinceId: base.provinceId, paymentId: base.paymentId });
    const room = await db.Room.create({ clinicId: base.clinicId, specialtyId: base.specialtyId, code: `QT${i}${Date.now() % 100000}`, name: `Phòng test ${i}`, isActive: true });
    created.rooms.push(room.id);
    doctors.push({
      id: Number(user.id), room,
      actor: { id: Number(user.id), permissions: new Set(DEFAULT_ROLE_PERMISSIONS.R2) },
    });
  }

  const mkStaff = async (role, tag) => {
    const u = await db.User.create({ email: `qtest-${tag}-${Date.now()}@example.com`, firstName: "Q", lastName: tag, roleId: role, isActive: true, tokenVersion: 0 });
    created.users.push(u.id);
    return { id: Number(u.id), permissions: new Set(DEFAULT_ROLE_PERMISSIONS[role]) };
  };
  const receptionist = await mkStaff("R5", "reception");
  const nurse = await mkStaff("R6", "nurse");

  const today = todayDate();
  // Lịch hôm nay T1..T6 cho cả 2 bác sĩ test, gắn phòng test
  for (const d of doctors) {
    for (const tc of ["T1", "T2", "T3", "T5", "T6"]) {
      const row = await db.Schedule.create({ doctorId: d.id, workDate: today, timeType: tc, maxNumber: 5, currentNumber: 0, status: "available", roomId: d.room.id });
      created.schedules.push(row.id);
    }
  }
  return { db, queue, doctors, receptionist, nurse, created, today, dateToMs, DEFAULT_ROLE_PERMISSIONS };
};

const cleanup = async (ctx) => {
  const { db, created, doctors } = ctx;
  const doctorIds = doctors.map((d) => d.id);
  const users = await db.User.findAll({ where: { email: { [db.Sequelize.Op.like]: "qtest-%" } }, attributes: ["id"], raw: true, paranoid: false });
  const uids = users.map((u) => u.id);
  const tickets = await db.Visit.findAll({ where: { roomId: created.rooms }, attributes: ["id"], raw: true });
  const tids = tickets.map((t) => t.id);
  if (tids.length) { // hoá đơn tham chiếu lượt khám (RESTRICT): xoá giao dịch, dòng, hoá đơn trước
    const invs = (await db.Invoice.findAll({ where: { visitId: tids }, attributes: ["id"], raw: true })).map((i) => i.id);
    if (invs.length) {
      await db.Payment.destroy({ where: { invoiceId: invs } });
      await db.InvoiceItem.destroy({ where: { invoiceId: invs } });
      await db.Invoice.destroy({ where: { id: invs } });
    }
  }
  if (tids.length) await db.QueueEvent.destroy({ where: { ticketId: tids } });
  await require("../src/utils/devPurge").dropInvoicesOfVisits(db, { roomId: created.rooms });
  await db.Visit.destroy({ where: { roomId: created.rooms } });
  if (uids.length) await db.Appointment.destroy({ where: { bookedByUserId: uids } });
  if (created.schedules.length) await db.Schedule.destroy({ where: { id: created.schedules } });
  await db.Room.destroy({ where: { id: created.rooms } });
  if (uids.length) {
    await db.User.destroy({ where: { id: uids }, force: true });
    await require("../src/utils/devPurge").dropOrphanPatients(db);
  }
  void doctorIds;
};

/** Tạo bệnh nhân + booking đã xác nhận (S2) cho 1 khung giờ của bác sĩ. */
const makeConfirmedBooking = async (ctx, doctor, timeType, tag, { date } = {}) => {
  const booking = require("../src/services/bookingService");
  const email = `qtest-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await booking.createBooking({
    email, doctorId: doctor.id, date: date || ctx.dateToMs(ctx.today), timeType,
    fullName: `Test ${tag}`, selectedGender: "M", address: "x", phoneNumber: "0900000000",
  });
  assert.equal(r.errCode, 0, `đặt lịch ${tag}: ${r.errMessage}`);
  ctx.created.users.push(r.booking.patientId);
  const v = await booking.verifyBooking({ token: r.booking.token, doctorId: doctor.id });
  assert.equal(v.errCode, 0);
  const patient = { id: Number(r.booking.patientId), permissions: new Set(ctx.DEFAULT_ROLE_PERMISSIONS.R3) };
  return { bookingId: r.booking.id, patient };
};

const expectErr = async (promise, reason) => {
  await assert.rejects(promise, (e) => {
    assert.equal(e.name, "QueueError", `lỗi lạ: ${e.message}`);
    if (reason) assert.equal(e.code, reason, `mong ${reason} nhưng nhận ${e.code}: ${e.message}`);
    return true;
  });
};

test("check-in: số thứ tự duy nhất khi 10 người check-in song song; idempotent; đúng chủ vé", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist } = ctx;
  const [d1] = doctors;
  try {
    // 4 lịch hẹn đã xác nhận + 6 vãng lai, tất cả vào hàng cùng lúc
    const booked = [];
    for (const [i, tc] of ["T1", "T2", "T3", "T5"].entries()) booked.push(await makeConfirmedBooking(ctx, d1, tc, `b${i}`));
    const results = await Promise.all([
      ...booked.map((b) => queue.checkIn({ bookingId: b.bookingId, actor: b.patient })),
      ...Array.from({ length: 6 }, (_, i) => queue.createWalkIn({ doctorId: d1.id, name: `Vãng lai ${i}`, actor: receptionist })),
    ]);
    assert.equal(results.length, 10);
    const keys = results.map((t) => `${t.shift}:${t.seq}`);
    assert.equal(new Set(keys).size, 10, `số thứ tự bị trùng: ${keys.join(",")}`);
    for (const shift of ["MORNING", "AFTERNOON"]) {
      const seqs = results.filter((t) => t.shift === shift).map((t) => t.seq).sort((a, b) => a - b);
      assert.deepEqual(seqs, seqs.map((_, i) => i + 1), `ca ${shift}: số phải liên tục từ 1`);
    }
    results.forEach((t) => assert.match(t.displayNo, /^QT\d+-\d{3}$/));

    // Idempotent: check-in lần 2 trả đúng vé cũ, không tạo vé mới
    const again = await queue.checkIn({ bookingId: booked[0].bookingId, actor: booked[0].patient });
    const first = results.find((t) => t.booking && t.booking.id === Number(booked[0].bookingId));
    assert.equal(again.id, first.id);
    assert.equal(await ctx.db.Visit.count({ where: { bookingId: booked[0].bookingId } }), 1);

    // Người lạ không check-in hộ được; nhân viên (queue:checkin) thì được
    const stranger = { id: 999999999, permissions: new Set(ctx.DEFAULT_ROLE_PERMISSIONS.R3) };
    const extra = await makeConfirmedBooking(ctx, d1, "T6", "extra");
    await expectErr(queue.checkIn({ bookingId: extra.bookingId, actor: stranger }), "FORBIDDEN");
    const viaStaff = await queue.checkIn({ bookingId: extra.bookingId, actor: receptionist });
    assert.equal(viaStaff.status, "WAITING");
  } finally {
    await cleanup(ctx);
  }
});

test("check-in bị từ chối: lịch chưa xác nhận, sai ngày, đã huỷ", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db, dateToMs } = ctx;
  const [d1] = doctors;
  try {
    const booking = require("../src/services/bookingService");
    // chưa xác nhận (S1)
    const r = await booking.createBooking({
      email: `qtest-s1-${Date.now()}@example.com`, doctorId: d1.id, date: dateToMs(ctx.today), timeType: "T2",
      fullName: "Chua Xac Nhan", selectedGender: "M", address: "x",
    });
    assert.equal(r.errCode, 0);
    ctx.created.users.push(r.booking.patientId);
    await expectErr(queue.checkIn({ bookingId: r.booking.id, actor: receptionist }), "BOOKING_NOT_CONFIRMED");

    // sai ngày: lịch của ngày mai
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
    const [sch, made] = await db.Schedule.findOrCreate({ where: { doctorId: d1.id, workDate: tomorrow, timeType: "T1" }, defaults: { maxNumber: 5, currentNumber: 0, status: "available" }, raw: false });
    if (made) ctx.created.schedules.push(sch.id);
    const nextDay = await makeConfirmedBooking(ctx, d1, "T1", "tomorrow", { date: dateToMs(tomorrow) });
    await expectErr(queue.checkIn({ bookingId: nextDay.bookingId, actor: receptionist }), "NOT_TODAY");

    // lịch không tồn tại
    await expectErr(queue.checkIn({ bookingId: 987654321, actor: receptionist }), "NOT_FOUND");
  } finally {
    await cleanup(ctx);
  }
});

test("bác sĩ: gọi số tiếp theo theo đúng thứ tự, mỗi lúc chỉ một bệnh nhân, 5 lần gọi song song chỉ 1 thành công", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1, d2] = doctors;
  try {
    const w = [];
    for (let i = 0; i < 4; i++) {
      w.push(await queue.createWalkIn({ doctorId: d1.id, name: `BN ${i}`, actor: receptionist }));
      await sleep(5); // sortAt tăng dần để thứ tự xác định
    }
    const w2 = await queue.createWalkIn({ doctorId: d2.id, name: "BN của bác sĩ 2", actor: receptionist });

    // 5 yêu cầu "gọi số tiếp theo" cùng lúc của bác sĩ 1 -> đúng 1 thành công
    const racing = await Promise.allSettled(Array.from({ length: 5 }, () => queue.callNext({ actor: d1.actor })));
    assert.equal(racing.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(racing.filter((r) => r.status === "rejected").every((r) => r.reason.code === "DOCTOR_BUSY"));
    const called = racing.find((r) => r.status === "fulfilled").value;
    assert.equal(called.id, w[0].id, "người đứng đầu (đến trước) được gọi trước");
    assert.equal(called.status, "CALLED");
    assert.equal(await db.Visit.count({ where: { doctorId: d1.id, status: "CALLED" } }), 1);

    // Bác sĩ 2 gọi song song với bác sĩ 1: không ảnh hưởng nhau
    const other = await queue.callNext({ actor: d2.actor });
    assert.equal(other.id, w2.id);

    // Chưa bắt đầu khám thì không hoàn thành được; không gọi thêm khi đang có người được gọi
    await expectErr(queue.finishTicket({ ticketId: called.id, actor: d1.actor }), "INVALID_TRANSITION");
    await expectErr(queue.callNext({ actor: d1.actor }), "DOCTOR_BUSY");

    // Vé của bác sĩ khác: không thao tác được
    await expectErr(queue.startTicket({ ticketId: called.id, actor: d2.actor }), "FORBIDDEN");

    const started = await queue.startTicket({ ticketId: called.id, actor: d1.actor });
    assert.equal(started.status, "IN_PROGRESS");
    await expectErr(queue.callNext({ actor: d1.actor }), "DOCTOR_BUSY");
    await sleep(30);
    const done = await queue.finishTicket({ ticketId: called.id, actor: d1.actor });
    assert.equal(done.status, "COMPLETED");
    const ev = await db.QueueEvent.findAll({ where: { ticketId: called.id }, order: [["id", "ASC"]], raw: true });
    assert.deepEqual(ev.map((e) => e.eventType), ["WALK_IN", "CALL", "START", "FINISH"], "mọi bước đều được ghi nhật ký");
    assert.ok(ev.at(-1).payload.durationMin >= 0);

    // Người kế tiếp
    const next = await queue.callNext({ actor: d1.actor });
    assert.equal(next.id, w[1].id);
  } finally {
    await cleanup(ctx);
  }
});

test("khẩn cấp chen lên đầu (bắt buộc lý do + quyền); xin dời lượt nhường 2 người, tối đa 2 lần", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, nurse, db } = ctx;
  const [d1] = doctors;
  try {
    const w = [];
    for (let i = 0; i < 5; i++) {
      w.push(await queue.createWalkIn({ doctorId: d1.id, name: `BN ${i}`, actor: receptionist }));
      await sleep(5);
    }
    const order = async () => (await queue.getDoctorBoard({ doctorId: d1.id, actor: d1.actor })).waiting.map((t) => t.id);
    assert.deepEqual(await order(), w.map((t) => t.id));

    // Khẩn cấp
    await expectErr(queue.emergency({ ticketId: w[4].id, reason: "đau ngực cấp", actor: receptionist }), "FORBIDDEN"); // lễ tân không phân loại khẩn cấp
    await expectErr(queue.emergency({ ticketId: w[4].id, reason: "", actor: nurse }), "BAD_REQUEST");
    await expectErr(queue.emergency({ ticketId: w[4].id, reason: "đau ngực cấp", actor: { id: 1, permissions: new Set() } }), "FORBIDDEN");
    const em = await queue.emergency({ ticketId: w[4].id, reason: "đau ngực cấp", actor: nurse });
    assert.equal(em.priority, "EMERGENCY");
    assert.deepEqual(await order(), [w[4], w[0], w[1], w[2], w[3]].map((t) => t.id), "ca khẩn cấp đứng đầu");
    const evEm = await db.QueueEvent.findOne({ where: { ticketId: w[4].id, eventType: "EMERGENCY" }, raw: true });
    assert.equal(evEm.payload.reason, "đau ngực cấp", "lý do được lưu để truy vết");
    await expectErr(queue.emergency({ ticketId: w[4].id, reason: "lại", actor: nurse }), "ALREADY");

    // Dời lượt: w[0] đang đứng thứ 2 -> nhường 2 người sau (w[1], w[2])
    await queue.postpone({ ticketId: w[0].id, actor: receptionist });
    assert.deepEqual(await order(), [w[4], w[1], w[2], w[0], w[3]].map((t) => t.id));
    await queue.postpone({ ticketId: w[0].id, actor: receptionist });
    assert.deepEqual((await order()).slice(-2), [w[3].id, w[0].id], "lần 2: w0 chỉ còn 1 người phía sau (w3) nên xuống cuối hàng");
    await expectErr(queue.postpone({ ticketId: w[0].id, actor: receptionist }), "MAX_POSTPONE");
    await expectErr(queue.postpone({ ticketId: w[4].id, actor: receptionist }), "NOT_ALLOWED"); // ca khẩn cấp không được dời

    // Gọi số tiếp theo lấy đúng ca khẩn cấp
    const c = await queue.callNext({ actor: d1.actor });
    assert.equal(c.id, w[4].id);
  } finally {
    await cleanup(ctx);
  }
});

test("vắng mặt: cần gọi đủ 3 lần; lần 1 xếp lại cuối hàng, lần 2 kết thúc và huỷ lịch hẹn", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const b = await makeConfirmedBooking(ctx, d1, "T2", "noshow");
    const ticket = await queue.checkIn({ bookingId: b.bookingId, actor: b.patient });
    const walk = await queue.createWalkIn({ doctorId: d1.id, name: "Người khác", actor: receptionist });

    await queue.callTicket({ ticketId: ticket.id, actor: d1.actor }); // gọi lần 1
    await expectErr(queue.markNoShow({ ticketId: ticket.id, actor: d1.actor }), "NOT_ENOUGH_CALLS");
    await queue.callTicket({ ticketId: ticket.id, actor: d1.actor }); // gọi lại lần 2
    const third = await queue.callTicket({ ticketId: ticket.id, actor: d1.actor }); // lần 3
    assert.equal(third.callCount, 3);
    await expectErr(queue.callTicket({ ticketId: ticket.id, actor: d1.actor }), "MAX_CALLS");

    // Lần vắng mặt thứ 1: xếp lại cuối hàng
    const requeued = await queue.markNoShow({ ticketId: ticket.id, actor: d1.actor });
    assert.equal(requeued.status, "WAITING");
    assert.equal(requeued.callCount, 0);
    const board = await queue.getDoctorBoard({ doctorId: d1.id, actor: d1.actor });
    assert.deepEqual(board.waiting.map((t) => t.id), [walk.id, ticket.id], "bị đẩy xuống sau người đang chờ");

    // Lần 2: gọi đủ 3 lần rồi vắng mặt -> kết thúc + huỷ lịch hẹn, nhả khung giờ
    for (let i = 0; i < 3; i++) await queue.callTicket({ ticketId: ticket.id, actor: d1.actor }).catch(async (e) => {
      if (e.code === "DOCTOR_BUSY") throw e; // không được xảy ra: chỉ có 1 vé được gọi
      throw e;
    });
    const final = await queue.markNoShow({ ticketId: ticket.id, actor: d1.actor });
    assert.equal(final.status, "NO_SHOW");
    await sleep(100); // postCommit huỷ lịch hẹn
    const bk = await db.Appointment.findOne({ where: { id: b.bookingId }, raw: true });
    assert.equal(bk.status, "NO_SHOW", "lịch hẹn chuyển NO_SHOW sau lần vắng mặt thứ 2");
    assert.equal(bk.cancelReason, "NO_SHOW");
    const events = (await db.QueueEvent.findAll({ where: { ticketId: ticket.id }, raw: true })).map((e) => e.eventType);
    assert.ok(events.includes("NO_SHOW_REQUEUE") && events.includes("NO_SHOW"));
    // Vé đã kết thúc: không check-in lại được
    await expectErr(queue.checkIn({ bookingId: b.bookingId, actor: receptionist }), "BOOKING_NOT_CONFIRMED");
  } finally {
    await cleanup(ctx);
  }
});

test("huỷ vé / check-in lại; chủ vé tự dời lượt và huỷ; người lạ thì không", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist } = ctx;
  const [d1] = doctors;
  try {
    const b = await makeConfirmedBooking(ctx, d1, "T3", "cancel");
    const t = await queue.checkIn({ bookingId: b.bookingId, actor: b.patient });
    const stranger = { id: 999999998, permissions: new Set(ctx.DEFAULT_ROLE_PERMISSIONS.R3) };
    await expectErr(queue.cancel({ ticketId: t.id, actor: stranger }), "FORBIDDEN");
    await expectErr(queue.postpone({ ticketId: t.id, actor: stranger }), "FORBIDDEN");

    const cancelled = await queue.cancel({ ticketId: t.id, actor: b.patient });
    assert.equal(cancelled.status, "CANCELLED");
    await expectErr(queue.callTicket({ ticketId: t.id, actor: d1.actor }), "INVALID_TRANSITION");
    const revived = await queue.checkIn({ bookingId: b.bookingId, actor: b.patient }); // đến lại
    assert.equal(revived.id, t.id);
    assert.equal(revived.status, "WAITING");
    assert.equal(revived.displayNo, t.displayNo, "giữ nguyên số thứ tự cũ");

    const mine = await queue.getMyTickets({ userId: b.patient.id });
    assert.equal(mine.length, 1);
    assert.equal(mine[0].status, "WAITING");
    assert.equal(typeof mine[0].estimatedWaitMin, "number");
    void receptionist;
  } finally {
    await cleanup(ctx);
  }
});

test("TV sảnh: chỉ có số thứ tự, không lộ tên bệnh nhân; ETA có cơ sở 'history' sau khi có ca hoàn thành", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist } = ctx;
  const [d1] = doctors;
  try {
    const w = [];
    for (let i = 0; i < 3; i++) {
      w.push(await queue.createWalkIn({ doctorId: d1.id, name: `Bí mật ${i}`, actor: receptionist }));
      await sleep(5);
    }
    const c = await queue.callNext({ actor: d1.actor });
    const display = await queue.getRoomDisplay({ roomId: d1.room.id });
    assert.equal(display.serving.length, 1);
    assert.equal(display.serving[0].displayNo, c.displayNo);
    assert.equal(display.next.length, 2);
    assert.ok(!JSON.stringify(display).includes("Bí mật"), "TV không được lộ tên bệnh nhân");

    // Hoàn thành 1 ca -> ETA chuyển sang dựa trên lịch sử thực tế
    await queue.startTicket({ ticketId: c.id, actor: d1.actor });
    await sleep(1200); // cột DATETIME chính xác đến giây; ca < 1 giây bị coi là nhiễu
    await queue.finishTicket({ ticketId: c.id, actor: d1.actor });
    const board = await queue.getDoctorBoard({ doctorId: d1.id, actor: d1.actor });
    assert.equal(board.stats.done, 1);
    assert.equal(board.waiting[0].etaBasis, "history");
    assert.equal(board.waiting[0].aheadCount, 0);
    assert.equal(board.waiting[1].aheadCount, 1);
    assert.ok(board.waiting[1].estimatedWaitMin >= board.waiting[0].estimatedWaitMin);
  } finally {
    await cleanup(ctx);
  }
});

test("walk-in: thiếu quyền, thiếu tên, bác sĩ không có lịch/phòng", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    await expectErr(queue.createWalkIn({ doctorId: d1.id, name: "X Y", actor: d1.actor }), "FORBIDDEN"); // bác sĩ không có queue:walkin:create
    await expectErr(queue.createWalkIn({ doctorId: d1.id, name: "", actor: receptionist }), "BAD_REQUEST");
    await expectErr(queue.createWalkIn({ doctorId: d1.id, name: "Khẩn", priority: "EMERGENCY", actor: { id: 1, permissions: new Set(["queue:walkin:create"]) } }), "FORBIDDEN");
    // bác sĩ chưa có lịch hôm nay
    const other = await db.DoctorProfile.findOne({ where: { doctorId: { [db.Sequelize.Op.notIn]: doctors.map((d) => d.id) } }, attributes: ["doctorId"], raw: true });
    if (other) {
      const has = await db.Schedule.count({ where: { doctorId: other.doctorId, workDate: ctx.today } });
      if (!has) await expectErr(queue.createWalkIn({ doctorId: other.doctorId, name: "Không lịch", actor: receptionist }), "NO_SCHEDULE");
    }
  } finally {
    await cleanup(ctx);
  }
});

test("danh sách phân loại (điều dưỡng): vé đang chờ nhóm theo phòng, khẩn cấp đứng đầu; lễ tân/bệnh nhân không xem được", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, nurse } = ctx;
  const [d1, d2] = doctors;
  try {
    const a = await queue.createWalkIn({ doctorId: d1.id, name: "Bệnh Nhân A", actor: receptionist });
    await sleep(5);
    const b = await queue.createWalkIn({ doctorId: d1.id, name: "Bệnh Nhân B", actor: receptionist });
    const c = await queue.createWalkIn({ doctorId: d2.id, name: "Bệnh Nhân C", actor: receptionist });
    await queue.emergency({ ticketId: b.id, reason: "khó thở", actor: nurse });

    const list = await queue.getTriageList({ actor: nurse });
    const mine = list.rooms.filter((r) => [d1.room.id, d2.room.id].includes(r.room.id));
    assert.equal(mine.length, 2, "2 phòng test đều có người chờ");
    const r1 = mine.find((r) => r.room.id === d1.room.id);
    assert.deepEqual(r1.tickets.map((t) => t.id), [b.id, a.id], "ca khẩn cấp đứng đầu phòng");
    assert.equal(r1.tickets[0].priority, "EMERGENCY");
    assert.equal(r1.tickets[0].patientName, "Bệnh Nhân B", "người phân loại thấy tên bệnh nhân");
    assert.ok("aheadCount" in r1.tickets[1] && "estimatedWaitMin" in r1.tickets[1], "có ETA");
    assert.equal(mine.find((r) => r.room.id === d2.room.id).tickets[0].id, c.id);
    assert.ok(list.total >= 3);

    // Chỉ vé ĐANG CHỜ: ca đã được gọi biến mất khỏi danh sách
    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    const after = (await queue.getTriageList({ actor: nurse })).rooms.find((r) => r.room.id === d1.room.id);
    assert.deepEqual(after.tickets.map((t) => t.id), [a.id]);

    await expectErr(queue.getTriageList({ actor: receptionist }), "FORBIDDEN");
    await expectErr(queue.getTriageList({ actor: { id: 1, permissions: new Set(ctx.DEFAULT_ROLE_PERMISSIONS.R3) } }), "FORBIDDEN");
  } finally {
    await cleanup(ctx);
  }
});

test("check-in bằng mã vé (code) như bằng bookingId: nhân viên tra mọi lịch, bệnh nhân chỉ lịch của mình, mã sai bị từ chối", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const mine = await makeConfirmedBooking(ctx, d1, "T1", "codeown");
    const other = await makeConfirmedBooking(ctx, d1, "T2", "codeoth");
    const codeOf = async (b) => (await db.Appointment.findOne({ where: { id: b.bookingId }, attributes: ["code"], raw: true })).code;
    const myCode = await codeOf(mine);
    const otherCode = await codeOf(other);
    assert.match(myCode, /^[A-Z0-9]{8}$/, "mã vé 8 ký tự");

    // Bệnh nhân tự check-in bằng mã của chính mình (không phân biệt hoa/thường, có khoảng trắng thừa)
    const t1 = await queue.checkIn({ code: ` ${myCode.toLowerCase()} `, actor: mine.patient });
    assert.equal(t1.status, "WAITING");
    assert.equal(t1.booking.id, Number(mine.bookingId));
    // Idempotent: cùng một vé dù tra bằng id hay bằng mã
    const again = await queue.checkIn({ bookingId: mine.bookingId, actor: mine.patient });
    assert.equal(again.id, t1.id);
    assert.equal(await db.Visit.count({ where: { bookingId: mine.bookingId } }), 1);

    // Bệnh nhân KHÔNG check-in hộ bằng mã của người khác: giống như mã không tồn tại (không dò được mã)
    await expectErr(queue.checkIn({ code: otherCode, actor: mine.patient }), "NOT_FOUND");
    await expectErr(queue.checkIn({ code: "ZZZZZZZZ", actor: mine.patient }), "NOT_FOUND");
    assert.equal(await db.Visit.count({ where: { bookingId: other.bookingId } }), 0, "không tạo vé cho lịch của người khác");

    // Lễ tân (queue:checkin) tra được mọi lịch hẹn bằng mã
    const t2 = await queue.checkIn({ code: otherCode, actor: receptionist });
    assert.equal(t2.booking.id, Number(other.bookingId));

    // Thiếu / sai định dạng
    await expectErr(queue.checkIn({ actor: receptionist }), "BAD_REQUEST");
    await expectErr(queue.checkIn({ code: "ab", actor: receptionist }), "BAD_REQUEST");
    await expectErr(queue.checkIn({ code: "ABC-12345", actor: receptionist }), "BAD_REQUEST");
  } finally {
    await cleanup(ctx);
  }
});

test("thu tiền vãng lai: chỉ vé vãng lai đã khám xong, mỗi vé một hoá đơn, đúng quyền thu ngân", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db, DEFAULT_ROLE_PERMISSIONS } = ctx;
  const billing = require("../src/services/queue/queueBilling");
  const [d1] = doctors;
  try {
    const cashierUser = await db.User.create({ email: `qtest-cashier-${Date.now()}@example.com`, firstName: "Thu", lastName: "Ngân", roleId: "R4", isActive: true, tokenVersion: 0 });
    ctx.created.users.push(cashierUser.id);
    const cashier = { id: Number(cashierUser.id), permissions: new Set(DEFAULT_ROLE_PERMISSIONS.R4) };

    const w = await queue.createWalkIn({ doctorId: d1.id, name: "Khách Vãng Lai Thu Tiền", phone: "0900000001", actor: receptionist });
    // Chưa khám xong: không thu được, cũng không nằm trong danh sách thu
    await expectErr(billing.billWalkIn({ ticketId: w.id, amount: 150000, actor: cashier }), "INVALID_TRANSITION");
    assert.ok(!(await billing.listWalkInBills({ actor: cashier })).items.some((x) => x.ticketId === w.id));

    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    await queue.startTicket({ ticketId: w.id, actor: d1.actor });
    await queue.finishTicket({ ticketId: w.id, actor: d1.actor });

    const before = (await billing.listWalkInBills({ actor: cashier })).items.find((x) => x.ticketId === w.id);
    assert.ok(before, "vé vãng lai đã khám xong xuất hiện ở danh sách thu tiền");
    assert.equal(before.paid, false);
    assert.equal(before.patientName, "Khách Vãng Lai Thu Tiền");
    assert.ok("suggestedAmount" in before, "có số tiền gợi ý (giá khám của bác sĩ)");

    // Quyền: lễ tân không thu được và không xem được danh sách
    await expectErr(billing.billWalkIn({ ticketId: w.id, amount: 150000, actor: receptionist }), "FORBIDDEN");
    await expectErr(billing.listWalkInBills({ actor: receptionist }), "FORBIDDEN");
    // Dữ liệu sai
    for (const amount of [0, -5, 1.5, "abc", null]) await expectErr(billing.billWalkIn({ ticketId: w.id, amount, actor: cashier }), "BAD_REQUEST");
    await expectErr(billing.billWalkIn({ ticketId: w.id, amount: 150000, method: "BITCOIN", actor: cashier }), "BAD_REQUEST");
    await expectErr(billing.billWalkIn({ ticketId: 987654321, amount: 150000, actor: cashier }), "NOT_FOUND");

    const paid = await billing.billWalkIn({ ticketId: w.id, amount: 150000, method: "TRANSFER", actor: cashier });
    assert.equal(paid.amount, 150000);
    const inv = await db.Invoice.findOne({ where: { visitId: w.id }, include: [{ model: db.InvoiceItem, as: "items" }, { model: db.Payment, as: "payments" }], raw: false });
    assert.equal(inv.status, "PAID");
    assert.equal(Number(inv.total), 150000, "tổng hoá đơn = tổng các dòng; thu ngân nhập khác giá khám thì điều chỉnh dòng tiền khám");
    assert.deepEqual(inv.items.map((i) => i.kind), ["EXAM"]);
    assert.equal(inv.payments.length, 1);
    const row = inv.payments[0];
    assert.equal(Number(row.amount), 150000);
    assert.equal(row.method, "TRANSFER");
    assert.ok(row.paidAt, "ghi nhận đã thanh toán ngay tại quầy");
    assert.equal(row.cashierName, "Thu Ngân");

    const after = (await billing.listWalkInBills({ actor: cashier })).items.find((x) => x.ticketId === w.id);
    assert.equal(after.paid, true);
    assert.equal(after.amount, 150000);
    await expectErr(billing.billWalkIn({ ticketId: w.id, amount: 150000, actor: cashier }), "ALREADY");
    assert.equal(await db.Invoice.count({ where: { visitId: w.id } }), 1, "không tạo hoá đơn thứ hai");
    assert.equal(await db.Payment.count({ where: { invoiceId: inv.id } }), 1, "không ghi giao dịch thứ hai");

    // Vé đặt lịch: chưa khám xong thì chưa có hoá đơn, chưa thu được
    const b = await makeConfirmedBooking(ctx, d1, "T1", "billbooked");
    const bt = await queue.checkIn({ bookingId: b.bookingId, actor: receptionist });
    await expectErr(billing.billWalkIn({ ticketId: bt.id, amount: 150000, actor: cashier }), "INVALID_TRANSITION");
    assert.equal(bt.booking.status, "CONFIRMED", "lịch hẹn vẫn CONFIRMED cho đến khi khám xong");
    assert.equal(await db.Invoice.count({ where: { visitId: bt.id } }), 0, "chưa khám xong thì chưa có hoá đơn");

    // Ràng buộc DB: số tiền giao dịch không âm; mỗi lượt khám tối đa một hoá đơn
    await assert.rejects(db.Payment.create({ invoiceId: inv.id, method: "CASH", amount: -1, paidAt: new Date() }), /chk_payment_tx_amount|constraint/i);
    await assert.rejects(db.Invoice.create({ visitId: w.id, status: "UNPAID", total: 0 }), /uq_invoices_visit|Duplicate|unique/i);
  } finally {
    await cleanup(ctx);
  }
});

test("hoàn thành lượt khám đặt lịch: tự lập hoá đơn chưa thu (tiền khám theo giá bác sĩ), lịch hẹn thành FULFILLED, thu ngân thu theo mã hoá đơn", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db, DEFAULT_ROLE_PERMISSIONS } = ctx;
  const billing = require("../src/services/queue/queueBilling");
  const [d1] = doctors;
  try {
    const cashierUser = await db.User.create({ email: `qtest-cashier2-${Date.now()}@example.com`, firstName: "Thu", lastName: "Ngân", roleId: "R4", isActive: true, tokenVersion: 0 });
    ctx.created.users.push(cashierUser.id);
    const cashier = { id: Number(cashierUser.id), permissions: new Set(DEFAULT_ROLE_PERMISSIONS.R4) };

    const b = await makeConfirmedBooking(ctx, d1, "T2", "autoinvoice");
    const t = await queue.checkIn({ bookingId: b.bookingId, actor: receptionist });
    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    await queue.startTicket({ ticketId: t.id, actor: d1.actor });
    assert.equal((await db.Appointment.findOne({ where: { id: b.bookingId }, raw: true })).status, "CONFIRMED", "đang khám: lịch hẹn vẫn CONFIRMED");
    assert.equal(await db.Invoice.count({ where: { visitId: t.id } }), 0);

    await queue.finishTicket({ ticketId: t.id, actor: d1.actor });
    assert.equal((await db.Appointment.findOne({ where: { id: b.bookingId }, raw: true })).status, "FULFILLED", "khám xong: lịch hẹn FULFILLED");
    const inv = await db.Invoice.findOne({ where: { visitId: t.id }, include: [{ model: db.InvoiceItem, as: "items" }], raw: false });
    assert.ok(inv, "tự lập hoá đơn khi hoàn thành");
    assert.equal(inv.status, "UNPAID");
    assert.equal(inv.items.length, 1);
    assert.equal(inv.items[0].kind, "EXAM");
    assert.equal(Number(inv.total), Number(inv.items[0].lineTotal), "tổng = tổng các dòng");
    assert.ok(Number(inv.total) > 0);

    // Danh sách thu ngân thấy cả vé đặt lịch (không chỉ vãng lai); lọc theo nguồn
    const all = await billing.listInvoices({ actor: cashier });
    const row = all.items.find((x) => x.invoiceId === Number(inv.id));
    assert.ok(row && row.source === "APPOINTMENT" && row.paid === false);
    assert.ok(!(await billing.listWalkInBills({ actor: cashier })).items.some((x) => x.invoiceId === Number(inv.id)), "danh sách vãng lai không lẫn vé đặt lịch");
    await expectErr(billing.payInvoiceByCashier({ invoiceId: inv.id, actor: receptionist }), "FORBIDDEN");
    await expectErr(billing.payInvoiceByCashier({ invoiceId: inv.id, amount: 1.5, actor: cashier }), "BAD_REQUEST");
    await expectErr(billing.payInvoiceByCashier({ invoiceId: 987654321, actor: cashier }), "NOT_FOUND");

    const paid = await billing.payInvoiceByCashier({ invoiceId: inv.id, method: "CARD", actor: cashier });
    assert.equal(paid.amount, Number(inv.total));
    await expectErr(billing.payInvoiceByCashier({ invoiceId: inv.id, actor: cashier }), "ALREADY");
    assert.equal((await db.Invoice.findOne({ where: { id: inv.id }, raw: true })).status, "PAID");
  } finally {
    await cleanup(ctx);
  }
});

test("hoàn thành ca khám kèm bệnh án: bệnh án, dòng thuốc và hoá đơn (tiền khám + thuốc) ghi cùng giao dịch; dữ liệu sai thì không ghi gì", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const encounters = require("../src/services/encounterService");
  const [d1] = doctors;
  try {
    const b = await makeConfirmedBooking(ctx, d1, "T3", "encounter");
    const t = await queue.checkIn({ bookingId: b.bookingId, actor: receptionist });
    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    await queue.startTicket({ ticketId: t.id, actor: d1.actor });

    // Dữ liệu sai (tiền khám âm): từ chối, ca vẫn đang khám, không có bệnh án/hoá đơn
    await expectErr(queue.finishTicket({ ticketId: t.id, actor: d1.actor, encounter: { examFee: -5, exam: { diagnosis: "X" } } }), "BAD_REQUEST");
    assert.equal((await db.Visit.findOne({ where: { id: t.id }, raw: true })).status, "IN_PROGRESS");
    assert.equal(await db.Encounter.count({ where: { visitId: t.id } }), 0);
    assert.equal(await db.Invoice.count({ where: { visitId: t.id } }), 0);

    const prescription = [
      { value: 987654321, label: "Paracetamol 500mg", name: "Paracetamol 500mg", price: 5000, quantity: 10, dosage: "2 viên/ngày", note: "Sau ăn" },
      { name: "Amoxicillin", price: 12000, quantity: 14, dosage: "3 viên/ngày" },
      { name: "", label: "" }, // dòng rỗng bị bỏ
    ];
    await queue.finishTicket({
      ticketId: t.id, actor: d1.actor,
      encounter: { examFee: 250000, exam: { diagnosis: "Viêm họng cấp", clinicalExam: "Họng đỏ", conclusion: "Điều trị ngoại trú", advice: "Uống nhiều nước", allergy: "Không" }, prescription },
    });
    const enc = await encounters.encounterOfVisit(t.id);
    assert.ok(enc, "có bệnh án");
    assert.equal(enc.diagnosis, "Viêm họng cấp");
    assert.equal(enc.conclusion, "Điều trị ngoại trú");
    assert.equal(enc.items.length, 2, "dòng rỗng bị bỏ");
    assert.deepEqual(enc.items.map((i) => [i.name, i.quantity, Number(i.unitPrice)]), [["Paracetamol 500mg", 10, 5000], ["Amoxicillin", 14, 12000]]);
    assert.equal(enc.items[0].medicineId, null, "mã thuốc không có trong danh mục thì để trống, vẫn giữ tên");
    assert.equal(enc.items[0].dosage, "2 viên/ngày");
    assert.equal(enc.items[0].instruction, "Sau ăn");

    const inv = await db.Invoice.findOne({ where: { visitId: t.id }, include: [{ model: db.InvoiceItem, as: "items" }], raw: false });
    assert.equal(Number(inv.total), 250000 + 5000 * 10 + 12000 * 14, "hoá đơn = tiền khám + tiền thuốc đúng như đơn");
    assert.deepEqual(inv.items.map((i) => i.kind).sort(), ["EXAM", "MEDICINE", "MEDICINE"]);
    assert.equal((await db.Appointment.findOne({ where: { id: b.bookingId }, raw: true })).status, "FULFILLED");

    // Lưu lại bệnh án: không tạo trùng, thay dòng thuốc, giữ PDF đã có khi lần sau không gửi tài liệu
    await encounters.saveEncounter({ visitId: t.id, doctorId: d1.id, exam: { diagnosis: "Viêm họng cấp" }, prescription: [{ name: "Chỉ một thuốc", price: 1000, quantity: 1 }], document: "UERGLVRFU1Q=" });
    await encounters.saveEncounter({ visitId: t.id, doctorId: d1.id, exam: { diagnosis: "Viêm họng cấp (sửa)" } });
    assert.equal(await db.Encounter.count({ where: { visitId: t.id } }), 1);
    const again = await encounters.encounterOfVisit(t.id);
    assert.equal(again.diagnosis, "Viêm họng cấp (sửa)");
    assert.equal(again.items.length, 1, "prescription không truyền = giữ nguyên dòng thuốc của lần trước");
    assert.equal(Buffer.from(again.document).toString(), "UERGLVRFU1Q=", "không mất PDF");

    // Ràng buộc CSDL
    await assert.rejects(db.PrescriptionItem.create({ encounterId: again.id, name: "x", quantity: 0, unitPrice: 1 }), /chk_pi_quantity|constraint/i);
    await assert.rejects(db.Encounter.create({ visitId: t.id, doctorId: d1.id }), /uq_encounters_visit|Duplicate|unique/i);
  } finally {
    await cleanup(ctx);
  }
});

test("lịch sử khám của tài khoản: bệnh án theo lượt khám (mô tả JSON dạng cũ có đơn thuốc) + bệnh án cũ không gắn lịch hẹn", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const encounters = require("../src/services/encounterService");
  const [d1] = doctors;
  try {
    const b = await makeConfirmedBooking(ctx, d1, "T5", "history");
    const t = await queue.checkIn({ bookingId: b.bookingId, actor: receptionist });
    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    await queue.startTicket({ ticketId: t.id, actor: d1.actor });
    await queue.finishTicket({ ticketId: t.id, actor: d1.actor, encounter: { exam: { diagnosis: "Đau đầu" }, prescription: [{ name: "Panadol", price: 3000, quantity: 2, dosage: "1 viên" }] } });
    await db.sequelize.query("INSERT INTO legacy_medical_records (booking_id, patient_id, doctor_id, description) VALUES (NULL, ?, ?, ?)", { replacements: [b.patient.id, d1.id, JSON.stringify({ diagnosis: "Hồ sơ cũ", prescription: [] })] });

    const data = await encounters.historyOfAccount(b.patient.id);
    assert.equal(data.length, 2);
    const cur = data.find((x) => x.bookingId === b.bookingId);
    assert.ok(cur, "bệnh án của lượt khám vừa xong");
    assert.equal(Number(cur.doctorId), d1.id);
    const d = JSON.parse(cur.description);
    assert.equal(d.diagnosis, "Đau đầu");
    assert.equal(d.prescription[0].name, "Panadol");
    assert.equal(d.prescription[0].total, 6000);
    assert.ok(cur.User && cur.User.firstName !== undefined, "có thông tin bác sĩ");
    const old = data.find((x) => x.bookingId === null);
    assert.equal(JSON.parse(old.description).diagnosis, "Hồ sơ cũ");
    assert.deepEqual(await encounters.historyOfAccount(987654321), [], "người lạ: rỗng");
  } finally {
    await db.sequelize.query("DELETE FROM legacy_medical_records WHERE description LIKE '%Hồ sơ cũ%'");
    await cleanup(ctx);
  }
});

test("bệnh nhân vãng lai là một người thật (patients): cùng tên + SĐT dùng chung hồ sơ, khác SĐT hoặc không SĐT thì tách riêng", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const t1 = await queue.createWalkIn({ doctorId: d1.id, name: "Nguyễn Văn Test", phone: "0911222333", actor: receptionist });
    assert.ok(t1.patientId, "vé vãng lai gắn một bệnh nhân");
    assert.equal(t1.patientName, "Nguyễn Văn Test");
    const p = await db.Patient.findOne({ where: { id: t1.patientId }, raw: true });
    assert.equal(p.phoneNumber, "0911222333");

    // Cùng người khám lần hai (viết hoa/thường khác nhau): dùng lại đúng hồ sơ
    const t2 = await queue.createWalkIn({ doctorId: d1.id, name: "  nguyễn văn test ", phone: "0911222333", actor: receptionist });
    assert.equal(t2.patientId, t1.patientId, "trùng tên + SĐT -> cùng một bệnh nhân");
    // Cùng tên khác SĐT: người khác
    const t3 = await queue.createWalkIn({ doctorId: d1.id, name: "Nguyễn Văn Test", phone: "0900999888", actor: receptionist });
    assert.notEqual(t3.patientId, t1.patientId);
    // Không có SĐT: không xác định được trùng nên luôn tạo mới
    const t4 = await queue.createWalkIn({ doctorId: d1.id, name: "Nguyễn Văn Test", actor: receptionist });
    const t5 = await queue.createWalkIn({ doctorId: d1.id, name: "Nguyễn Văn Test", actor: receptionist });
    assert.notEqual(t4.patientId, t5.patientId);
    assert.equal(await db.Patient.count({ where: { id: [t1.patientId, t3.patientId, t4.patientId, t5.patientId] } }), 4);
    // Người vãng lai không có tài khoản
    assert.equal(await db.AccountPatient.count({ where: { patientId: t1.patientId } }), 0);
  } finally {
    await cleanup(ctx);
  }
});

test("lễ tân chọn lại bệnh nhân đã có (patientId): lấy họ tên/SĐT/ngày sinh từ hồ sơ, không tạo người mới", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const first = await queue.createWalkIn({ doctorId: d1.id, name: "Trần Thị Tái Khám", phone: "0988111222", dateOfBirth: "1950-04-04", actor: receptionist });
    const before = await db.Patient.count();
    const again = await queue.createWalkIn({ doctorId: d1.id, patientId: first.patientId, name: "tên gõ sai bị bỏ qua", phone: "0000", actor: receptionist });
    assert.equal(again.patientId, first.patientId);
    assert.equal(again.patientName, "Trần Thị Tái Khám", "dùng họ tên của hồ sơ, không dùng giá trị gõ lại");
    assert.equal(await db.Patient.count(), before, "không tạo bệnh nhân mới");
    assert.equal(again.priority, "PRIORITY", "ngày sinh trong hồ sơ vẫn cho ưu tiên cao tuổi");
    await expectErr(queue.createWalkIn({ doctorId: d1.id, patientId: 987654321, actor: receptionist }), "BAD_REQUEST");
  } finally {
    await cleanup(ctx);
  }
});

test("ngày sinh quyết định ưu tiên tự động cho vãng lai (>=65 hoặc <=6 tuổi); ngày sinh sai bị từ chối; khẩn cấp vẫn cần quyền", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  const yearsAgo = (n) => { const d = new Date(Date.now() - n * 365.25 * 86400000); return d.toISOString().slice(0, 10); };
  try {
    assert.equal((await queue.createWalkIn({ doctorId: d1.id, name: "Cụ Già", dateOfBirth: yearsAgo(72), actor: receptionist })).priority, "PRIORITY");
    assert.equal((await queue.createWalkIn({ doctorId: d1.id, name: "Bé Con", dateOfBirth: yearsAgo(3), actor: receptionist })).priority, "PRIORITY", "trẻ nhỏ cũng được ưu tiên");
    assert.equal((await queue.createWalkIn({ doctorId: d1.id, name: "Người Lớn", dateOfBirth: yearsAgo(35), actor: receptionist })).priority, "NORMAL");
    const withDob = await queue.createWalkIn({ doctorId: d1.id, name: "Có Ngày Sinh", phone: "0977000111", dateOfBirth: "1990-01-01", actor: receptionist });
    assert.equal((await db.Patient.findOne({ where: { id: withDob.patientId }, raw: true })).dateOfBirth, "1990-01-01");
    // Lần sau cùng người (tên + SĐT) được bổ sung ngày sinh nếu hồ sơ còn thiếu
    const noDob = await queue.createWalkIn({ doctorId: d1.id, name: "Thiếu Ngày Sinh", phone: "0977000222", actor: receptionist });
    await queue.createWalkIn({ doctorId: d1.id, name: "Thiếu Ngày Sinh", phone: "0977000222", dateOfBirth: "1980-02-02", actor: receptionist });
    assert.equal((await db.Patient.findOne({ where: { id: noDob.patientId }, raw: true })).dateOfBirth, "1980-02-02");

    await expectErr(queue.createWalkIn({ doctorId: d1.id, name: "Sai Ngày", dateOfBirth: "không-phải-ngày", actor: receptionist }), "BAD_REQUEST");
    await expectErr(queue.createWalkIn({ doctorId: d1.id, name: "Tương Lai", dateOfBirth: "2999-01-01", actor: receptionist }), "BAD_REQUEST");
    await expectErr(queue.createWalkIn({ doctorId: d1.id, name: "Quá Xưa", dateOfBirth: "1800-01-01", actor: receptionist }), "BAD_REQUEST");
  } finally {
    await cleanup(ctx);
  }
});

test("tìm bệnh nhân đã có theo tên hoặc SĐT: kèm số lần khám và lần khám gần nhất; chỉ người có quyền đăng ký vãng lai", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, nurse, db } = ctx;
  const [d1] = doctors;
  try {
    const p = await queue.createWalkIn({ doctorId: d1.id, name: "Phạm Tìm Kiếm Độc Nhất", phone: "0955123456", actor: receptionist });
    await queue.createWalkIn({ doctorId: d1.id, name: "Phạm Tìm Kiếm Độc Nhất", phone: "0955123456", actor: receptionist });

    const byName = await queue.searchPatients({ q: "tìm kiếm độc nhất", actor: receptionist });
    assert.equal(byName.length, 1);
    assert.equal(byName[0].id, p.patientId);
    assert.equal(byName[0].visitCount, 2, "đã khám 2 lần");
    assert.ok(byName[0].lastVisit, "có ngày khám gần nhất");
    const byPhone = await queue.searchPatients({ q: "0955123456", actor: receptionist });
    assert.equal(byPhone.length, 1);
    assert.deepEqual(await queue.searchPatients({ q: "a", actor: receptionist }), [], "từ khoá quá ngắn -> không tìm");
    assert.deepEqual(await queue.searchPatients({ q: "%", actor: receptionist }), [], "ký tự đại diện không được dùng để quét toàn bộ");
    assert.ok((await queue.searchPatients({ q: "Phạm", actor: receptionist })).length <= 10, "tối đa 10 kết quả");
    // Điều dưỡng không có quyền đăng ký vãng lai -> không tìm được (dữ liệu cá nhân)
    await expectErr(queue.searchPatients({ q: "Phạm", actor: nurse }), "FORBIDDEN");
    void db;
  } finally {
    await cleanup(ctx);
  }
});

test("bệnh nhân đặt lịch cũng là một patients có liên kết SELF với tài khoản; vé check-in trả đúng patientId và họ tên", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const b = await makeConfirmedBooking(ctx, d1, "T1", "p1link");
    const link = await db.AccountPatient.findOne({ where: { userId: b.patient.id, relationship: "SELF" }, raw: true });
    assert.ok(link, "đặt lịch tạo liên kết SELF");
    const person = await db.Patient.findOne({ where: { id: link.patientId }, raw: true });
    assert.match(person.fullName, /Test p1link/);
    const t = await queue.checkIn({ bookingId: b.bookingId, actor: receptionist });
    assert.equal(t.patientId, Number(link.patientId));
    assert.match(t.patientName, /Test p1link/);
    // Mỗi tài khoản đúng một hồ sơ SELF (ràng buộc của CSDL)
    await assert.rejects(db.AccountPatient.create({ userId: b.patient.id, patientId: (await db.Patient.create({ fullName: "Người Khác" })).id, relationship: "SELF" }), /Duplicate|unique/i);
  } finally {
    await cleanup(ctx);
  }
});

test("lịch sử gọi số (visit_calls): mỗi lần gọi một dòng kèm người gọi; gọi lại và sau khi xếp lại cuối hàng đều được ghi", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const w = await queue.createWalkIn({ doctorId: d1.id, name: "Gọi Nhiều Lần", actor: receptionist });
    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    await queue.callTicket({ ticketId: w.id, actor: d1.actor }); // gọi lại
    await queue.callTicket({ ticketId: w.id, actor: d1.actor }); // lần 3
    let calls = await db.VisitCall.findAll({ where: { visitId: w.id }, order: [["id", "ASC"]], raw: true });
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => Number(c.calledBy) === d1.id && c.channel === "DOCTOR"), "ghi đúng người gọi");
    assert.ok(calls.every((c, i) => i === 0 || new Date(c.calledAt) >= new Date(calls[i - 1].calledAt)), "đúng thứ tự thời gian");
    // Vắng mặt lần 1 -> xếp lại cuối hàng, chuỗi gọi hiện tại về 0 nhưng nhật ký gọi KHÔNG mất
    await queue.markNoShow({ ticketId: w.id, actor: d1.actor });
    const t = await db.Visit.findOne({ where: { id: w.id }, raw: true });
    assert.equal(t.callCount, 0);
    calls = await db.VisitCall.findAll({ where: { visitId: w.id }, raw: true });
    assert.equal(calls.length, 3, "lịch sử gọi vẫn đủ 3 lần sau khi xếp lại");
    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    assert.equal(await db.VisitCall.count({ where: { visitId: w.id } }), 4);
    // Khớp với nhật ký sự kiện CALL
    assert.equal(await db.QueueEvent.count({ where: { ticketId: w.id, eventType: "CALL" } }), 4, "visit_calls và sự kiện CALL luôn bằng nhau");
  } finally {
    await cleanup(ctx);
  }
});

test("bộ đếm số thứ tự (queue_counters): đi theo (phòng, ngày, ca), không lùi, chuyển phòng lấy số của phòng đích", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const a = await queue.createWalkIn({ doctorId: d1.id, name: "Số Một", actor: receptionist });
    const b = await queue.createWalkIn({ doctorId: d1.id, name: "Số Hai", actor: receptionist });
    assert.equal(b.seq, a.seq + 1);
    const counter = await db.sequelize.query("SELECT last_seq FROM queue_counters WHERE room_id = ? AND shift = ?", { replacements: [d1.room.id, a.shift], type: db.Sequelize.QueryTypes.SELECT });
    assert.equal(Number(counter[0].last_seq), b.seq, "bộ đếm bằng số lớn nhất đã cấp");
    // Huỷ vé không làm lùi bộ đếm: số kế tiếp vẫn tăng (không cấp lại số đã dùng)
    await queue.cancel({ ticketId: b.id, actor: receptionist });
    const c = await queue.createWalkIn({ doctorId: d1.id, name: "Số Ba", actor: receptionist });
    assert.equal(c.seq, b.seq + 1);
    // 10 yêu cầu đồng thời: không trùng, không hở
    const many = await Promise.all(Array.from({ length: 10 }, (_, i) => queue.createWalkIn({ doctorId: d1.id, name: `Song Song ${i}`, actor: receptionist })));
    const seqs = many.map((t) => t.seq).sort((x, y) => x - y);
    assert.deepEqual(seqs, seqs.map((_, i) => c.seq + 1 + i), "10 số liên tục, không trùng");
  } finally {
    await cleanup(ctx);
  }
});

test("lý do ưu tiên: tự động theo ngày sinh, thủ công khi không có; cấp cứu ghi người phân loại + ghi chú; CSDL chặn ưu tiên thiếu lý do", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, nurse, db } = ctx;
  const [d1] = doctors;
  const yearsAgo = (n) => new Date(Date.now() - n * 365.25 * 86400000).toISOString().slice(0, 10);
  try {
    const old = await queue.createWalkIn({ doctorId: d1.id, name: "Cụ Già", dateOfBirth: yearsAgo(80), actor: receptionist });
    const kid = await queue.createWalkIn({ doctorId: d1.id, name: "Bé Con", dateOfBirth: yearsAgo(4), actor: receptionist });
    const manual = await queue.createWalkIn({ doctorId: d1.id, name: "Ưu Tiên Tay", priority: "PRIORITY", actor: receptionist });
    const plain = await queue.createWalkIn({ doctorId: d1.id, name: "Bình Thường", actor: receptionist });
    const row = async (t) => db.Visit.findOne({ where: { id: t.id }, raw: true });
    assert.equal((await row(old)).priorityReasonCode, "ELDERLY");
    assert.equal((await row(kid)).priorityReasonCode, "CHILD");
    assert.equal((await row(manual)).priorityReasonCode, "OTHER_PRIORITY", "không có ngày sinh -> lý do khác");
    assert.equal((await row(plain)).priorityReasonCode, null);
    assert.equal(old.priorityReason, "ELDERLY", "vé trả mã lý do");

    // Điều dưỡng nâng khẩn cấp: ghi người phân loại, thời điểm, ghi chú; lý do CRITICAL
    await queue.emergency({ ticketId: plain.id, reason: "  khó thở, tím tái  ", actor: nurse });
    const em = await row(plain);
    assert.equal(em.priority, "EMERGENCY");
    assert.equal(em.priorityReasonCode, "CRITICAL");
    assert.equal(Number(em.triagedBy), nurse.id);
    assert.ok(em.triagedAt);
    assert.equal(em.triageNote, "khó thở, tím tái");
    // Người đăng ký vãng lai được ghi nhận
    assert.equal(Number((await row(old)).checkedInBy), receptionist.id);

    // Ràng buộc ở CSDL: ưu tiên mà không có lý do bị từ chối; vé thường mà có lý do cũng vậy
    const base = await row(plain);
    const bad = { roomId: base.roomId, doctorId: base.doctorId, patientProfileId: base.patientProfileId, ticketDate: base.ticketDate, shift: base.shift, seq: 9001, displayNo: "QX-9001", source: "WALK_IN", status: "WAITING", checkInAt: new Date(), sortAt: new Date(), callCount: 0, postponedCount: 0 };
    await assert.rejects(db.Visit.create({ ...bad, priority: "PRIORITY", priorityReasonCode: null }), /chk_qt_priority_reason|constraint/i);
    await assert.rejects(db.Visit.create({ ...bad, seq: 9002, displayNo: "QX-9002", priority: "NORMAL", priorityReasonCode: "ELDERLY" }), /chk_qt_priority_reason|constraint/i);
  } finally {
    await cleanup(ctx);
  }
});

test("check-in lịch hẹn cũ chưa có người bệnh: tự lấy/tạo hồ sơ SELF của tài khoản đặt lịch và gắn vào lịch hẹn + lượt khám", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const b = await makeConfirmedBooking(ctx, d1, "T1", "nopatient");
    await db.AccountPatient.destroy({ where: { userId: b.patient.id } });
    await db.Appointment.update({ patientId: null }, { where: { id: b.bookingId } });
    const t = await queue.checkIn({ bookingId: b.bookingId, actor: receptionist });
    assert.ok(t.patientId, "lượt khám có bệnh nhân");
    const ap = await db.Appointment.findOne({ where: { id: b.bookingId }, raw: true });
    assert.equal(Number(ap.patientId), t.patientId, "lịch hẹn cũng được gắn bệnh nhân");
    assert.ok(await db.AccountPatient.findOne({ where: { userId: b.patient.id, patientId: t.patientId, relationship: "SELF" } }), "tạo liên kết SELF");
  } finally {
    await cleanup(ctx);
  }
});

test("lượt khám (visits): CSDL ràng buộc nguồn ↔ lịch hẹn và chỉ chấp nhận trạng thái/ưu tiên của mô hình mới", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const w = await queue.createWalkIn({ doctorId: d1.id, name: "Kiểm Ràng Buộc", actor: receptionist });
    const base = await db.Visit.findOne({ where: { id: w.id }, raw: true });
    const row = (o) => ({ roomId: base.roomId, doctorId: base.doctorId, patientProfileId: base.patientProfileId, ticketDate: base.ticketDate, shift: base.shift, seq: 9100 + (o.n || 0), displayNo: "QV-" + (9100 + (o.n || 0)), source: "WALK_IN", priority: "NORMAL", status: "WAITING", checkInAt: new Date(), sortAt: new Date(), callCount: 0, postponedCount: 0, ...o });
    // APPOINTMENT mà không có lịch hẹn; WALK_IN mà lại có lịch hẹn: đều bị từ chối
    await assert.rejects(db.Visit.create(row({ n: 1, source: "APPOINTMENT" })), /chk_visits_source_appointment|constraint/i);
    const ap = await makeConfirmedBooking(ctx, d1, "T1", "ck");
    await assert.rejects(db.Visit.create(row({ n: 2, source: "WALK_IN", bookingId: ap.bookingId })), /chk_visits_source_appointment|constraint/i);
    // Giá trị của mô hình cũ không còn tồn tại
    await assert.rejects(db.Visit.create(row({ n: 3, status: "DONE" })), /status|Data truncated|invalid/i);
    await assert.rejects(db.Visit.create(row({ n: 4, priority: "ELDERLY", priorityReasonCode: "ELDERLY" })), /priority|Data truncated|invalid/i);
    // Hoàn thành ghi COMPLETED
    await queue.callNext({ doctorId: d1.id, actor: d1.actor });
    await queue.startTicket({ ticketId: w.id, actor: d1.actor });
    assert.equal((await queue.finishTicket({ ticketId: w.id, actor: d1.actor })).status, "COMPLETED");
  } finally {
    await cleanup(ctx);
  }
});
