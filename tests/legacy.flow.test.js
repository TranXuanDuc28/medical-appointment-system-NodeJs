/**
 * TEST ĐẶC TẢ (characterization) hợp đồng API CŨ của luồng khám → thanh toán trên MySQL thật (mặc định BỎ QUA; RUN_DB_TESTS=1).
 * Từ pha 5a trạng thái thu tiền nằm ở HOÁ ĐƠN (invoices) của lượt khám; lớp tương thích vẫn trả đúng hình dạng mà giao diện cũ đọc:
 * lịch hẹn đã khám xong = FULFILLED, thu ngân thấy hoá đơn (UNPAID/PAID) trong `invoice`.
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
  const fx = require("./helpers/billing")(db);

  const base = await db.DoctorProfile.findOne({ attributes: ["specialtyId", "priceId", "provinceId", "paymentId"], raw: true, order: [["doctorId", "ASC"]] });
  assert.ok(base, "cần ít nhất 1 bác sĩ có hồ sơ để sao chuyên khoa/giá");
  const doctor = await db.User.create({ email: `legtest-doc-${Date.now()}@example.com`, firstName: "BS", lastName: "Legacy", roleId: "R2", isActive: true, tokenVersion: 0 });
  created.users.push(doctor.id);
  await db.DoctorProfile.create({ doctorId: doctor.id, specialtyId: base.specialtyId, priceId: base.priceId, provinceId: base.provinceId, paymentId: base.paymentId });

  await db.DoctorProfileTranslation.create({ doctorId: doctor.id, lang: "vi", clinicName: "Phòng khám test", clinicAddress: "Đà Nẵng", note: "legacy", description: "legacy" });
  let n = 0;
  /** kind: "S2" (đã xác nhận) | "S4" (huỷ) | "DONE" (đã khám xong, có hoá đơn; invoice = { exam, medicines, paid }) */
  const makeBooking = async (kind, invoice) => {
    n += 1;
    const tc = ["T1", "T2", "T3", "T5", "T6", "T7"][n % 6];
    const sch = await db.Schedule.create({ doctorId: doctor.id, workDate: DATE, timeType: tc, maxNumber: 5, currentNumber: 0, status: "available" });
    created.schedules.push(sch.id);
    const u = await db.User.create({ email: `legtest-${n}-${Date.now()}@example.com`, firstName: "BN", lastName: `Legacy${n}`, roleId: "R3", isActive: true, tokenVersion: 0 });
    created.users.push(u.id);
    const b = await db.Appointment.create({ code: `LG${Date.now() % 1e8}${n}`.slice(0, 16), doctorId: doctor.id, workDate: DATE, timeType: tc, bookedByUserId: u.id, status: { S2: "CONFIRMED", S4: "CANCELLED", DONE: "FULFILLED" }[kind], source: "ONLINE" });
    created.bookings.push(b.id);
    if (kind === "DONE") await fx.finishWithInvoice({ id: b.id, doctorId: doctor.id, workDate: DATE }, invoice || {});
    return { id: Number(b.id), patientId: Number(u.id), timeType: tc, email: u.email };
  };
  const statusOf = async (id) => (await db.Appointment.findOne({ where: { id }, raw: false })).status;
  const invoiceOf = fx.invoiceOf;

  const cleanup = async () => {
    await fx.cleanup();
    await db.Appointment.destroy({ where: { id: created.bookings } });
    if (created.schedules.length) await db.Schedule.destroy({ where: { id: created.schedules } });
    await db.DoctorProfile.destroy({ where: { doctorId: doctor.id } });
    if (created.users.length) await db.User.destroy({ where: { id: created.users }, force: true });
    await require("../src/utils/devPurge").dropOrphanPatients(db);
  };
  return { db, svc, patientSvc, dateMs: dateToMs(DATE), doctor, makeBooking, statusOf, invoiceOf, cleanup };
};

test("bước gửi hoá đơn sang thu ngân của luồng cũ không còn đổi gì: hoá đơn có từ lúc hoàn thành lượt khám; thiếu tham số vẫn báo lỗi", opt, async () => {
  const c = await setup();
  try {
    const done = await c.makeBooking("DONE", { medicines: [50000] });
    const r = await c.svc.postMedicalAppointmentStatus({ doctorId: c.doctor.id, patientId: done.patientId, timeType: done.timeType, date: c.dateMs });
    assert.equal(r.errCode, 0);
    const inv = await c.invoiceOf(done.id);
    assert.equal(inv.status, "UNPAID", "hoá đơn đã có sẵn ở trạng thái chưa thu");
    assert.equal(Number(inv.total), 350000);
    assert.equal(await c.statusOf(done.id), "FULFILLED", "lịch hẹn đã khám xong");
    assert.equal((await c.svc.postMedicalAppointmentStatus({ doctorId: c.doctor.id })).errCode, 1);
  } finally {
    await c.cleanup();
  }
});

test("thu ngân thu tiền mặt: chỉ lịch đã khám xong, hoá đơn chuyển PAID với đúng tổng; số tiền client gửi không được tin; thu lại không đổi", opt, async () => {
  const c = await setup();
  try {
    const done = await c.makeBooking("DONE", { exam: 300000, medicines: [20000, 30000] });
    const s2 = await c.makeBooking("S2");
    const base = (b) => ({ email: b.email, doctorId: c.doctor.id, patientId: b.patientId, timeType: b.timeType, bookingId: b.id, patientName: "BN", cashier: "Thu Ngân Test" });

    // Lịch chưa khám (CONFIRMED) không thu được và không có hoá đơn
    await c.svc.sendPayment({ ...base(s2), totalPrice: 300000 }, null);
    assert.equal(await c.statusOf(s2.id), "CONFIRMED");
    assert.equal(await c.invoiceOf(s2.id), null, "không tạo hoá đơn cho lịch chưa khám");

    // Client gửi số tiền sai (1đ): hệ thống vẫn thu đúng tổng hoá đơn
    const r = await c.svc.sendPayment({ ...base(done), totalPrice: 1, paymentMethod: "CASH", date: Date.now() }, null);
    assert.equal(r.errCode, 0);
    const inv = await c.invoiceOf(done.id);
    assert.equal(inv.status, "PAID");
    assert.equal(inv.payments.length, 1);
    const pay = inv.payments[0];
    assert.equal(Number(pay.amount), 350000);
    assert.ok(pay.paidAt, "ghi nhận thời điểm thanh toán");
    assert.equal(pay.cashierName, "Thu Ngân Test");
    assert.equal(pay.method, "CASH");
    assert.deepEqual(inv.items.map((i) => [i.kind, Number(i.lineTotal)]).sort(), [["EXAM", 300000], ["MEDICINE", 20000], ["MEDICINE", 30000]]);

    // Thu lần hai: không đổi
    await c.svc.sendPayment({ ...base(done), totalPrice: 999999 }, null);
    const again = await c.invoiceOf(done.id);
    assert.equal(again.payments.length, 1, "mỗi hoá đơn một giao dịch");
    assert.equal(Number(again.payments[0].amount), 350000, "không ghi đè hoá đơn đã thu");
  } finally {
    await c.cleanup();
  }
});

test("danh sách: bác sĩ thấy lịch xác nhận + đã khám của mình, thu ngân chỉ thấy lịch đã có hoá đơn (UNPAID/PAID) kèm hoá đơn; không lẫn", opt, async () => {
  const c = await setup();
  try {
    const s2 = await c.makeBooking("S2");
    const unpaid = await c.makeBooking("DONE", { exam: 300000 });
    const paid = await c.makeBooking("DONE", { exam: 300000, paid: true });
    const s4 = await c.makeBooking("S4");

    const asDoctor = await c.svc.getListPatientForDoctor(c.doctor.id, "R2", c.dateMs, "vi");
    assert.equal(asDoctor.errCode, 0);
    const docIds = asDoctor.data.map((b) => Number(b.id)).sort();
    assert.deepEqual(docIds, [s2.id, unpaid.id, paid.id].sort(), "bác sĩ: lịch đã xác nhận và đã khám, không có lịch huỷ");
    const row = asDoctor.data.find((b) => Number(b.id) === s2.id);
    // Hợp đồng với giao diện bác sĩ (ManagePatient): trạng thái chữ của lịch hẹn; patientId = id TÀI KHOẢN đặt lịch (tên cũ giữ lại), dù CSDL đã đổi mô hình
    assert.equal(row.status, "CONFIRMED");
    assert.ok(!("statusId" in row) && !("statusDataPatient" in row), "không còn mã trạng thái S cũ");
    assert.equal(Number(row.patientId), s2.patientId, "patientId của API cũ là tài khoản đặt lịch");
    assert.equal(asDoctor.data.find((b) => Number(b.id) === unpaid.id).status, "FULFILLED");
    assert.ok(row.patientData && row.timeTypeDataPatient && row.doctorInforData, "mỗi dòng có người bệnh, khung giờ, thông tin bác sĩ");

    const asCashier = await c.svc.getListPatientForDoctor(c.doctor.id, "R4", c.dateMs, "vi");
    const cashIds = asCashier.data.filter((b) => [s2.id, unpaid.id, paid.id, s4.id].includes(Number(b.id))).map((b) => Number(b.id)).sort();
    assert.deepEqual(cashIds, [unpaid.id, paid.id].sort(), "thu ngân: chỉ lịch đã có hoá đơn");
    const u = asCashier.data.find((b) => Number(b.id) === unpaid.id);
    const p = asCashier.data.find((b) => Number(b.id) === paid.id);
    // Màn hình thu ngân đọc hoá đơn thật: trạng thái UNPAID/PAID của hoá đơn, số tiền là SỐ
    assert.equal(u.invoice.status, "UNPAID");
    assert.equal(p.invoice.status, "PAID");
    assert.ok(!("bookingData" in u) && !("statusId" in u), "không còn hình dạng bookingData / mã S cũ");
    assert.equal(u.invoice.total, 300000);
    assert.equal(typeof u.invoice.total, "number");
    assert.equal(u.invoice.examinationFee, 300000);
    assert.equal(u.invoice.medicineFee, 0);
    assert.equal(u.invoice.paidAt, null);
    assert.equal(p.invoice.total, 300000);
    assert.ok(p.invoice.paidAt > 0 && p.invoice.paymentMethod, "đã thu: có thời điểm và hình thức");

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
    // lịch sử khám: API cũ trả mảng (rỗng khi chưa có bệnh án), thiếu tham số báo lỗi
    const h = await c.patientSvc.getPatientHistory(b.patientId);
    assert.equal(h.errCode, 0);
    assert.deepEqual(h.data, []);
    assert.equal((await c.patientSvc.getPatientHistory(null)).errCode, 1);
    assert.equal((await c.patientSvc.getPatientAppointments(999999999)).data.length, 0, "người lạ: danh sách rỗng");
  } finally {
    await c.cleanup();
  }
});
