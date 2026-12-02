/**
 * Test hiệu năng bão check-in (gộp ETA đồng thời, gộp phát socket). Cần MySQL thật (RUN_DB_TESTS=1). Gộp tạm 2 bác sĩ vào 1 chuyên khoa tạm,
 * gán phòng tạm vào lịch hôm nay, KHÔI PHỤC mọi thay đổi sau khi chạy (email "qtest-*", phòng "QB*").
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");

const enabled = process.env.RUN_DB_TESTS === "1";
const opt = { skip: !enabled };

after(async () => {
  if (enabled) await require("../src/models/index").sequelize.close();
});


const setup = async () => {
  const db = require("../src/models/index");
  const queue = require("../src/services/queue/queueService");
  const { DEFAULT_ROLE_PERMISSIONS } = require("../src/config/permissions");
  const { todayDate } = require("../src/utils/dateKey");
  const today = todayDate();

  // Bác sĩ RIÊNG của bài test (không sửa hồ sơ/lịch/phòng của bác sĩ demo, và không bị lịch sử khám của họ làm lệch ước tính chờ)
  const base = await db.DoctorProfile.findOne({ attributes: ["clinicId", "priceId", "provinceId", "paymentId"], raw: true, order: [["doctorId", "ASC"]] });
  assert.ok(base, "cần ít nhất 1 bác sĩ có hồ sơ trong DB để lấy phòng khám/mã giá");
  const undo = { schedules: [], created: [], rooms: [], specialtyId: null, users: [] };

  const specialty = await db.Specialty.create({ sortOrder: 0, isActive: true });
  undo.specialtyId = specialty.id;
  const clinicId = base.clinicId;

  const doctors = [];
  for (let i = 0; i < 2; i++) {
    const user = await db.User.create({ email: `qtest-perf${i}-${Date.now()}@example.com`, firstName: "BS", lastName: `Bal${i}`, roleId: "R2", isActive: true, tokenVersion: 0 });
    undo.users.push(user.id);
    await db.DoctorProfile.create({ doctorId: user.id, clinicId, specialtyId: specialty.id, priceId: base.priceId, provinceId: base.provinceId, paymentId: base.paymentId });
    const room = await db.Room.create({ clinicId, specialtyId: specialty.id, code: `QB${i}${Date.now() % 100000}`, name: `Phòng QB ${i}`, isActive: true });
    undo.rooms.push(room.id);
    // đủ lịch hôm nay cho cả 2 ca, gán phòng tạm
    for (const tc of ["T1", "T2", "T3", "T5", "T6"]) {
      const row = await db.Schedule.create({ doctorId: user.id, workDate: today, timeType: tc, maxNumber: 5, currentNumber: 0, status: "available", roomId: room.id });
      undo.created.push(row.id);
    }
    doctors.push({ id: Number(user.id), room });
  }
  const mkStaff = async (role, tag) => {
    const u = await db.User.create({ email: `qtest-${tag}-${Date.now()}@example.com`, firstName: "Q", lastName: tag, roleId: role, isActive: true, tokenVersion: 0 });
    undo.users.push(u.id);
    return { id: Number(u.id), permissions: new Set(DEFAULT_ROLE_PERMISSIONS[role]) };
  };
  const receptionist = await mkStaff("R5", "balance");
  return { db, queue, doctors, receptionist, specialtyId: Number(specialty.id), undo, DEFAULT_ROLE_PERMISSIONS };
};

const teardown = async (ctx) => {
  const { db, undo } = ctx;
  const tickets = await db.Visit.findAll({ where: { roomId: undo.rooms }, attributes: ["id"], raw: true });
  if (tickets.length) await db.QueueEvent.destroy({ where: { ticketId: tickets.map((t) => t.id) } });
  await require("../src/utils/devPurge").dropInvoicesOfVisits(db, { roomId: undo.rooms });
  await db.Visit.destroy({ where: { roomId: undo.rooms } });
  if (undo.created.length) await db.Schedule.destroy({ where: { id: undo.created } });
  await db.Room.destroy({ where: { id: undo.rooms } });
  if (undo.users.length) await db.User.destroy({ where: { id: undo.users }, force: true });
  await require("../src/utils/devPurge").dropOrphanPatients(db);
  await db.Specialty.destroy({ where: { id: undo.specialtyId } });
};


test("ETA gộp đồng thời: 12 vé vãng lai vào CÙNG bác sĩ cùng lúc, vé nào cũng có ETA gồm chính nó (không trả số cũ)", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => queue.createWalkIn({ doctorId: d1.id, name: `Đồng thời ${i}`, actor: receptionist })));
    const seqs = new Set();
    for (const t of out) {
      assert.equal(typeof t.estimatedWaitMin, "number", `vé ${t.displayNo} thiếu ETA (kết quả cũ không chứa vé này)`);
      assert.equal(typeof t.aheadCount, "number");
      assert.ok(t.aheadCount <= 11);
      seqs.add(t.seq);
    }
    assert.equal(seqs.size, 12, "số thứ tự không trùng");
    // Sau khi mọi thứ xong, ETA tính lại phải khớp thứ tự thật: người cuối có 11 người phía trước
    const last = out.reduce((a, b) => (a.seq > b.seq ? a : b));
    const fresh = await queue.getTicket(last.id);
    assert.equal(fresh.aheadCount, 11);
    // Thay đổi sau đó (huỷ 1 vé) phải được phản ánh ngay, không bị dính kết quả cũ
    await queue.cancel({ ticketId: out[0].id, actor: receptionist });
    assert.equal((await queue.getTicket(last.id)).aheadCount, 10);
  } finally {
    await teardown(ctx);
  }
});

test("ETA đang tính dở (đã đọc hàng cũ) KHÔNG được dùng chung cho vé vừa commit sau đó", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  const orig = db.Visit.findAll;
  let slow = false;
  // làm chậm đúng truy vấn "danh sách vé đang hoạt động" của computeEta để tạo cửa sổ chồng lấn có kiểm soát
  db.Visit.findAll = async function patched(opts) {
    const r = await orig.call(this, opts);
    if (slow && opts && opts.where && opts.where.status && opts.where.doctorId) await new Promise((ok) => setTimeout(ok, 300));
    return r;
  };
  try {
    const a = await queue.createWalkIn({ doctorId: d1.id, name: "Vé A", actor: receptionist });
    slow = true;
    const p1 = queue.getTicket(a.id); // bắt đầu tính ETA với hàng chỉ có A, rồi "ngủ" 300ms
    await new Promise((ok) => setTimeout(ok, 100));
    const b = await queue.createWalkIn({ doctorId: d1.id, name: "Vé B", actor: receptionist }); // commit trong lúc p1 đang dở
    await p1;
    assert.equal(typeof b.estimatedWaitMin, "number", "ETA của vé B phải được tính lại, không dùng kết quả dở dang chưa có B");
    assert.equal(b.aheadCount, 1);
  } finally {
    slow = false;
    db.Visit.findAll = orig;
    await teardown(ctx);
  }
});

test("ghi dự đoán AI chạy nền nhưng vẫn được ghi sau khi check-in", opt, async () => {
  const ctx = await setup();
  const { queue, doctors, receptionist, db } = ctx;
  const [d1] = doctors;
  try {
    const t = await queue.createWalkIn({ doctorId: d1.id, name: "Ghi nền", actor: receptionist });
    let rows = [];
    for (let i = 0; i < 40 && !rows.length; i++) {
      rows = await db.AiPrediction.findAll({ where: { ticketId: t.id }, raw: true });
      if (!rows.length) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(rows.length, 1, "phải có đúng 1 dòng ai_predictions cho vé");
  } finally {
    await db.AiPrediction.destroy({ where: { ticketId: ctx.undo.rooms.length ? (await db.Visit.findAll({ where: { roomId: ctx.undo.rooms }, attributes: ["id"], raw: true })).map((x) => x.id) : [] } });
    await teardown(ctx);
  }
});
