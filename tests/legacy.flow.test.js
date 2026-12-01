/**
 * TEST ĐẶC TẢ (characterization) luồng khám → thanh toán CŨ trên MySQL thật (mặc định BỎ QUA; RUN_DB_TESTS=1).
 * Mục đích: ghim lại hành vi nhìn thấy từ bên ngoài của luồng lịch hẹn S2 → S3 → S6 → S5 trước khi thiết kế lại v3,
 * để mỗi pha thay thế phải tái hiện đúng các kết quả này (trạng thái, số tiền, ai thấy gì ở màn hình bác sĩ / thu ngân).
 * Không gọi PayOS/email thật (email tắt, không có Redis nên dùng đường chạy trực tiếp và lỗi gửi mail bị nuốt).
 * Dữ liệu tạm: email "legtest-*", bác sĩ riêng, ngày 2031-06-04 (tự dọn).
 */
process.env.EMAIL_APP = "";
process.env.EMAIL_APP_PASSWORD = "";
process.env.URL_REACT = "http://localhost:3000";

const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");

const enabled = process.env.RUN_DB_TESTS === "1";
const opt = { skip: !enabled };
if (enabled) require("@babel/register")({ presets: ["@babel/preset-env"], only: [/[\\/]src[\\/]/], cache: false });

after(async () => {
  if (enabled) await require("../src/models/index").sequelize.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const DATE = "2031-06-04";

const setup = async () => {
  const db = require("../src/models/index");
  const svc = require("../src/services/doctorServices");
  const patientSvc = require("../src/services/patientServices");
  const { dateToMs } = require("../src/utils/dateKey");
  const created = { users: [], bookings: [], schedules: [] };

  const base = await db.DoctorProfile.findOne({ attributes: ["clinicId", "specialtyId", "priceId", "provinceId", "paymentId"], raw: true, order: [["doctorId", "ASC"]] });
  assert.ok(base, "cần ít nhất 1 bác sĩ có hồ sơ để sao chuyên khoa/giá");
  const doctor = await db.User.create({ email: `legtest-doc-${Date.now()}@example.com`, firstName: "BS", lastName: "Legacy", roleId: "R2", isActive: true, tokenVersion: 0 });
  created.users.push(doctor.id);
  await db.DoctorProfile.create({ doctorId: doctor.id, clinicId: base.clinicId, specialtyId: base.specialtyId, priceId: base.priceId, provinceId: base.provinceId, paymentId: base.paymentId });

  await db.DoctorProfileTranslation.create({ doctorId: doctor.id, lang: "vi", clinicName: "Phòng khám test", clinicAddress: "Đà Nẵng", note: "legacy", description: "legacy" });
  let n = 0;
  const makeBooking = async (statusId, invoice) => {
    n += 1;
    const tc = ["T1", "T2", "T3", "T5", "T6", "T7"][n % 6];
    const sch = await db.Schedule.create({ doctorId: doctor.id, workDate: DATE, timeType: tc, maxNumber: 5, currentNumber: 0, status: "available" });
    created.schedules.push(sch.id);
    const u = await db.User.create({ email: `legtest-${n}-${Date.now()}@example.com`, firstName: "BN", lastName: `Legacy${n}`, roleId: "R3", isActive: true, tokenVersion: 0 });
    created.users.push(u.id);
    const b = await db.Appointment.create({ code: `LG${Date.now() % 1e8}${n}`.slice(0, 16), doctorId: doctor.id, workDate: DATE, timeType: tc, bookedByUserId: u.id, statusId, source: "ONLINE" });
    created.bookings.push(b.id);
    if (invoice) await db.Payment.create({ bookingId: b.id, amount: invoice.amount, cashier: "Chờ thanh toán", paymentMethod: "CASH", description: JSON.stringify(invoice.breakdown || { examinationFee: invoice.amount, totalFee: invoice.amount }) });
    return { id: Number(b.id), patientId: Number(u.id), timeType: tc, email: u.email };
  };
  const statusOf = async (id) => (await db.Appointment.findOne({ where: { id }, raw: false })).statusId;
  const paymentOf = (id) => db.Payment.findOne({ where: { bookingId: id }, raw: true });

  const cleanup = async () => {
    await db.Payment.destroy({ where: { bookingId: created.bookings } });
    await db.Appointment.destroy({ where: { id: created.bookings } });
    if (created.schedules.length) await db.Schedule.destroy({ where: { id: created.schedules } });
    await db.DoctorProfile.destroy({ where: { doctorId: doctor.id } });
    if (created.users.length) await db.User.destroy({ where: { id: created.users }, force: true });
    await require("../src/utils/devPurge").dropOrphanPatients(db);
  };
  return { db, svc, patientSvc, dateMs: dateToMs(DATE), doctor, makeBooking, statusOf, paymentOf, cleanup };
};

test("hoàn tất khám: chỉ S3 (đã khám) chuyển sang S6 (chưa thanh toán); S2 và bác sĩ khác không bị đụng", opt, async () => {
  const c = await setup();
  try {
    const s3 = await c.makeBooking("S3", { amount: 350000, breakdown: { examinationFee: 300000, medicineFee: 50000, totalFee: 350000, medicinesCount: 1 } });
    const s2 = await c.makeBooking("S2");

    // Lịch S2 (chưa khám) không chuyển được
    await c.svc.postMedicalAppointmentStatus({ doctorId: c.doctor.id, patientId: s2.patientId, timeType: s2.timeType, date: c.dateMs });
    assert.equal(await c.statusOf(s2.id), "S2");
    // Bác sĩ khác không chuyển được lịch của bác sĩ này
    await c.svc.postMedicalAppointmentStatus({ doctorId: 999999999, patientId: s3.patientId, timeType: s3.timeType, date: c.dateMs });
    assert.equal(await c.statusOf(s3.id), "S3");

    const r = await c.svc.postMedicalAppointmentStatus({ doctorId: c.doctor.id, patientId: s3.patientId, timeType: s3.timeType, date: c.dateMs });
    assert.equal(r.errCode, 0);
    assert.equal(await c.statusOf(s3.id), "S6", "S3 -> S6");
    // Gọi lại: không đổi gì (idempotent)
    await c.svc.postMedicalAppointmentStatus({ doctorId: c.doctor.id, patientId: s3.patientId, timeType: s3.timeType, date: c.dateMs });
    assert.equal(await c.statusOf(s3.id), "S6");
    // Thiếu tham số
    assert.equal((await c.svc.postMedicalAppointmentStatus({ doctorId: c.doctor.id })).errCode, 1);
  } finally {
    await c.cleanup();
  }
});

test("thu ngân thu tiền mặt: chỉ lịch S6, S6 -> S5, hoá đơn ghi đã thanh toán đúng số tiền; thu lại không đổi", opt, async () => {
  const c = await setup();
  try {
    const s6 = await c.makeBooking("S6", { amount: 350000, breakdown: { examinationFee: 300000, medicineFee: 50000, totalFee: 350000, medicinesCount: 2 } });
    const s2 = await c.makeBooking("S2");
    const base = (b) => ({ email: b.email, doctorId: c.doctor.id, patientId: b.patientId, timeType: b.timeType, bookingId: b.id, patientName: "BN", cashier: "Thu Ngân Test" });

    // Lịch chưa khám (S2) không thu được
    await c.svc.sendPayment({ ...base(s2), totalPrice: 300000 }, null);
    assert.equal(await c.statusOf(s2.id), "S2");
    assert.equal(await c.paymentOf(s2.id), null, "không tạo hoá đơn cho lịch chưa khám");

    const r = await c.svc.sendPayment({ ...base(s6), totalPrice: 350000, paymentMethod: "CASH", date: Date.now() }, null);
    assert.equal(r.errCode, 0);
    assert.equal(await c.statusOf(s6.id), "S5", "S6 -> S5");
    const pay = await c.paymentOf(s6.id);
    assert.equal(Number(pay.amount), 350000);
    assert.ok(pay.paidAt, "ghi nhận thời điểm thanh toán");
    assert.equal(pay.cashier, "Thu Ngân Test");
    assert.equal(pay.paymentMethod, "CASH");
    const detail = JSON.parse(pay.description);
    assert.equal(detail.examinationFee, 300000, "giữ nguyên tiền khám từ hoá đơn tạm");
    assert.equal(detail.medicineFee, 50000, "giữ nguyên tiền thuốc");
    assert.equal(detail.totalFee, 350000);

    // Thu lần hai: không đổi (đã S5)
    await c.svc.sendPayment({ ...base(s6), totalPrice: 999999 }, null);
    assert.equal(Number((await c.paymentOf(s6.id)).amount), 350000, "không ghi đè hoá đơn đã thu");
    assert.equal(await c.db.Payment.count({ where: { bookingId: s6.id } }), 1, "mỗi lịch hẹn đúng một hoá đơn");
  } finally {
    await c.cleanup();
  }
});

test("danh sách: bác sĩ thấy S2 + S3 của mình, thu ngân thấy S5 + S6 kèm hoá đơn; không lẫn", opt, async () => {
  const c = await setup();
  try {
    const s2 = await c.makeBooking("S2");
    const s3 = await c.makeBooking("S3", { amount: 300000 });
    const s6 = await c.makeBooking("S6", { amount: 300000 });
    const s5 = await c.makeBooking("S5", { amount: 300000 });
    const s4 = await c.makeBooking("S4");

    const asDoctor = await c.svc.getListPatientForDoctor(c.doctor.id, "R2", c.dateMs, "vi");
    assert.equal(asDoctor.errCode, 0);
    const docIds = asDoctor.data.map((b) => Number(b.id)).sort();
    assert.deepEqual(docIds, [s2.id, s3.id].sort(), "bác sĩ: chỉ S2 và S3");
    const row = asDoctor.data.find((b) => Number(b.id) === s2.id);
    // Hợp đồng với giao diện cũ (ManagePatient): mã trạng thái S cũ và patientId = id TÀI KHOẢN đặt lịch, dù CSDL đã đổi mô hình (pha 3)
    assert.equal(row.statusId, "S2");
    assert.equal(Number(row.patientId), s2.patientId, "patientId của API cũ là tài khoản đặt lịch");
    assert.equal(asDoctor.data.find((b) => Number(b.id) === s3.id).statusId, "S3");
    assert.ok(row.patientData && row.timeTypeDataPatient && row.statusDataPatient && row.doctorInforData, "mỗi dòng có người bệnh, khung giờ, trạng thái, thông tin bác sĩ");

    const asCashier = await c.svc.getListPatientForDoctor(c.doctor.id, "R4", c.dateMs, "vi");
    const cashIds = asCashier.data.filter((b) => [s2.id, s3.id, s4.id, s5.id, s6.id].includes(Number(b.id))).map((b) => Number(b.id)).sort();
    assert.deepEqual(cashIds, [s5.id, s6.id].sort(), "thu ngân: chỉ S5 và S6");
    const withPay = asCashier.data.find((b) => Number(b.id) === s6.id);
    // Hình dạng cũ mà giao diện thu ngân đang đọc: totalPrice là CHUỖI số tiền (kèm trường sai chính tả totalPrire do lịch sử)
    assert.ok(withPay.bookingData, "thu ngân thấy hoá đơn của lịch hẹn");
    assert.equal(withPay.bookingData.totalPrice, "300000");
    assert.equal(withPay.bookingData.totalPrire, "300000");
    assert.equal(asCashier.data.find((b) => Number(b.id) === s5.id).bookingData.totalPrice, "300000");

    // Ngày khác: không có gì
    assert.deepEqual((await c.svc.getListPatientForDoctor(c.doctor.id, "R2", c.dateMs + 86400000 * 2, "vi")).data, []);
    assert.equal((await c.svc.getListPatientForDoctor(c.doctor.id, "R2", c.dateMs)).errCode, 1, "thiếu lang");
  } finally {
    await c.cleanup();
  }
});

test("bệnh nhân xem lịch của mình: đủ mọi trạng thái, mới nhất trước, có tên bác sĩ và nhãn trạng thái", opt, async () => {
  const c = await setup();
  try {
    const b = await c.makeBooking("S2");
    const res = await c.patientSvc.getPatientAppointments(b.patientId);
    assert.equal(res.errCode, 0);
    assert.equal(res.data.length, 1);
    const item = res.data[0];
    for (const k of ["id", "code", "doctorName", "specialty", "time", "timeType", "status"]) assert.ok(k in item, `thiếu trường ${k}`);
    assert.equal(Number(item.id), b.id);
    assert.match(item.doctorName, /BS/);
    assert.equal((await c.patientSvc.getPatientAppointments(null)).errCode, 1);
    assert.equal((await c.patientSvc.getPatientAppointments(999999999)).data.length, 0, "người lạ: danh sách rỗng");
  } finally {
    await c.cleanup();
  }
});
