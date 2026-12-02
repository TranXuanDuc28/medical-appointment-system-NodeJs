/**
 * Test bảo mật thanh toán online (chống đánh dấu "đã thanh toán" bằng số tiền nhỏ / tạo link tuỳ ý).
 * Cần MySQL thật: chạy khi RUN_DB_TESTS=1. Dữ liệu tạm: email "paytest-*", ngày 2031-05-06 (tự dọn).
 * PayOS được giả lập (không gọi mạng); email tắt.
 */
process.env.PAYOS_CLIENT_ID = "fake-client";
process.env.PAYOS_API_KEY = "fake-key";
process.env.PAYOS_CHECKSUM_KEY = "fake-checksum";
process.env.URL_REACT = "http://localhost:3000";
process.env.EMAIL_APP = "";
process.env.EMAIL_APP_PASSWORD = "";

const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");

const enabled = process.env.RUN_DB_TESTS === "1";
const opt = { skip: !enabled };

// doctorServices (và emailServices) dùng cú pháp import ES -> cần Babel khi chạy bằng node:test
if (enabled) require("@babel/register")({ presets: ["@babel/preset-env"], only: [/[\\/]src[\\/]/], cache: false });

after(async () => {
  if (enabled) await require("../src/models/index").sequelize.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const DATE = "2031-05-06";

const setup = async () => {
  const db = require("../src/models/index");
  const svc = require("../src/services/doctorServices");
  const payOS = require("../src/config/payos");
  assert.ok(payOS, "PayOS giả phải được khởi tạo");

  const calls = [];
  const realCreate = payOS.paymentRequests.create;
  payOS.paymentRequests.create = async (body) => {
    calls.push(body);
    return { checkoutUrl: "https://pay.test/x", qrCode: "qr", orderCode: body.orderCode };
  };

  const doc = await db.DoctorProfile.findOne({ attributes: ["doctorId"], raw: true });
  const created = { users: [], bookings: [], schedules: [] };
  const fx = require("./helpers/billing")(db);
  let n = 0;
  /**
   * kind: "S2" (đã xác nhận, chưa khám) | "S4" (huỷ) | "NOINV" (đã khám nhưng chưa có hoá đơn: dữ liệu lệch) | "DONE" (đã khám, hoá đơn chưa thu = amount) | "PAID" (đã thu = amount)
   */
  const makeBooking = async (kind, invoiceAmount) => {
    n += 1;
    const tc = ["T1", "T2", "T3", "T5", "T6", "T7"][n % 6];
    const [sch, made] = await db.Schedule.findOrCreate({
      where: { doctorId: doc.doctorId, workDate: DATE, timeType: tc }, defaults: { maxNumber: 5, currentNumber: 0, status: "available" }, raw: false,
    });
    if (made) created.schedules.push(sch.id);
    const u = await db.User.create({ email: `paytest-${n}-${Date.now()}@example.com`, firstName: "P", lastName: `T${n}`, roleId: "R3", isActive: true, tokenVersion: 0 });
    created.users.push(u.id);
    const b = await db.Appointment.create({ code: `PY${Date.now() % 1e8}${n}`.slice(0, 16), doctorId: doc.doctorId, workDate: DATE, timeType: tc, bookedByUserId: u.id, status: { S2: "CONFIRMED", S4: "CANCELLED", NOINV: "FULFILLED", DONE: "FULFILLED", PAID: "FULFILLED" }[kind], source: "ONLINE" });
    created.bookings.push(b.id);
    if (kind === "DONE" || kind === "PAID") await fx.finishWithInvoice({ id: b.id, doctorId: doc.doctorId, workDate: DATE }, { exam: invoiceAmount, paid: kind === "PAID" });
    return Number(b.id);
  };
  /** Trạng thái hiệu dụng: lịch hẹn chưa khám xong thì là status của lịch; đã khám xong thì PAID/UNPAID theo hoá đơn, FULFILLED nếu chưa có hoá đơn. */
  const statusOf = async (id) => {
    const a = await db.Appointment.findOne({ where: { id }, raw: false });
    if (a.status !== "FULFILLED") return a.status;
    const inv = await fx.invoiceOf(id);
    return !inv ? "FULFILLED" : inv.status;
  };
  const invoiceIdOf = async (id) => { const i = await fx.invoiceOf(id); return i ? Number(i.id) : null; };
  const send = (description, amount, tid) => svc.postConfirmPayment({ data: { description, amount, tid: tid || `t-${description}-${Date.now()}-${Math.random()}` } }, null);
  const webhook = (bookingId, amount, tid) => send(`BOOKING${bookingId}`, amount, tid);
  const webhookInv = (invoiceId, amount, tid) => send(`INV${invoiceId}`, amount, tid);

  const cleanup = async () => {
    payOS.paymentRequests.create = realCreate;
    await fx.cleanup();
    await db.Appointment.destroy({ where: { id: created.bookings } });
    if (created.schedules.length) await db.Schedule.destroy({ where: { id: created.schedules } });
    if (created.users.length) await db.User.destroy({ where: { id: created.users }, force: true });
  };
  return { svc, calls, makeBooking, statusOf, invoiceIdOf, webhook, webhookInv, cleanup, fx };
};

test("tạo link: từ chối lịch chưa khám / chưa có hoá đơn / đã thanh toán / mã sai, không gọi PayOS", opt, async () => {
  const s = await setup();
  try {
    const bad = [
      [await s.makeBooking("S2"), "chưa khám (S2, không hoá đơn)"],
      [await s.makeBooking("NOINV"), "đã khám nhưng chưa có hoá đơn"],
      [await s.makeBooking("DONE", 0), "hoá đơn 0đ"],
      [await s.makeBooking("PAID", 300000), "đã thanh toán"],
      [await s.makeBooking("S4"), "đã huỷ"],
    ];
    for (const [id, why] of bad) {
      const r = await s.svc.createPayOSPaymentLink({ bookingId: id, amount: 1000 });
      assert.notEqual(r.errCode, 0, `phải từ chối: ${why}`);
    }
    for (const x of [undefined, null, "abc", -5, 0, 999999999]) {
      assert.notEqual((await s.svc.createPayOSPaymentLink({ bookingId: x, amount: 1000 })).errCode, 0);
    }
    assert.equal(s.calls.length, 0, "không được gọi PayOS khi bị từ chối");
  } finally {
    await s.cleanup();
  }
});

test("tạo link: số tiền lấy từ hoá đơn, bỏ qua amount/description/returnUrl lạ từ client", opt, async () => {
  const s = await setup();
  try {
    const id = await s.makeBooking("DONE", 300000);
    const invId = await s.invoiceIdOf(id);
    const r = await s.svc.createPayOSPaymentLink({
      bookingId: id, amount: 1000, description: "TUY Y", returnUrl: "https://evil.example/steal", cancelUrl: "http://localhost:3000.evil.com/x",
    });
    assert.equal(r.errCode, 0);
    const body = s.calls[0];
    assert.equal(body.amount, 300000, "phải dùng số tiền hoá đơn");
    assert.equal(body.description, `INV${invId}`, "nội dung chuyển khoản mang mã hoá đơn");
    assert.equal(Math.floor(body.orderCode / 1e6), invId, "orderCode suy ra được hoá đơn");
    assert.equal(body.returnUrl, "http://localhost:3000/payment-success", "returnUrl lạ bị thay bằng mặc định");
    assert.equal(body.cancelUrl, "http://localhost:3000/payment-cancel", "tên miền giả mạo kiểu localhost:3000.evil.com bị chặn");
    assert.ok(Number.isSafeInteger(body.orderCode));

    // returnUrl thuộc frontend hệ thống thì được giữ
    await s.svc.createPayOSPaymentLink({ bookingId: id, returnUrl: "http://localhost:3000/payment-success?x=1" });
    assert.equal(s.calls[1].returnUrl, "http://localhost:3000/payment-success?x=1");
    assert.equal(s.calls[1].amount, 300000, "không gửi amount vẫn chạy (lấy từ hoá đơn)");
  } finally {
    await s.cleanup();
  }
});

test("webhook: lịch chưa khám (CONFIRMED) không được đánh dấu đã thanh toán dù chuyển 1.000đ", opt, async () => {
  const s = await setup();
  try {
    const noInvoice = await s.makeBooking("S2");
    const r = await s.webhook(noInvoice, 1000);
    assert.notEqual(r.errCode, 0);
    assert.equal(await s.statusOf(noInvoice), "CONFIRMED");

    const noInvoice2 = await s.makeBooking("NOINV");
    const r3 = await s.webhook(noInvoice2, 5000);
    assert.notEqual(r3.errCode, 0);
    assert.equal(await s.statusOf(noInvoice2), "FULFILLED", "không có hoá đơn hợp lệ thì không nhận");

    const zero = await s.makeBooking("DONE", 0);
    assert.notEqual((await s.webhook(zero, 5000)).errCode, 0, "hoá đơn 0đ không nhận");
    assert.equal(await s.statusOf(zero), "UNPAID");
  } finally {
    await s.cleanup();
  }
});

test("webhook: thiếu tiền bị từ chối; đủ tiền thì PAID; gửi lại cùng giao dịch không xử lý đôi", opt, async () => {
  const s = await setup();
  try {
    const id = await s.makeBooking("DONE", 300000);
    const short = await s.webhook(id, 1000);
    assert.notEqual(short.errCode, 0);
    assert.equal(await s.statusOf(id), "UNPAID");

    const ok = await s.webhook(id, 300000, `same-${id}`);
    assert.equal(ok.errCode, 0);
    assert.equal(await s.statusOf(id), "PAID");

    const again = await s.webhook(id, 300000, `same-${id}`);
    assert.equal(again.errCode, 0);
    assert.match(again.errMessage, /already processed/i);

    // trả dư vẫn nhận, ghi đúng số thực nhận
    const id3 = await s.makeBooking("DONE", 150000);
    assert.equal((await s.webhook(id3, 200000)).errCode, 0, "trả dư vẫn nhận");
    assert.equal(await s.statusOf(id3), "PAID");
    const inv3 = await s.fx.invoiceOf(id3);
    assert.equal(inv3.payments.length, 1);
    assert.equal(Number(inv3.payments[0].amount), 200000);
    assert.equal(inv3.payments[0].method, "TRANSFER_QR");
  } finally {
    await s.cleanup();
  }
});

test("webhook theo mã hoá đơn INV<id> (link mới): thiếu tiền bị từ chối, đủ tiền thì PAID, gửi lại không xử lý đôi, mã không tồn tại báo lỗi", opt, async () => {
  const s = await setup();
  try {
    const id = await s.makeBooking("DONE", 300000);
    const invId = await s.invoiceIdOf(id);
    assert.notEqual((await s.webhookInv(invId, 1000)).errCode, 0);
    assert.equal(await s.statusOf(id), "UNPAID");
    const ok = await s.webhookInv(invId, 300000, `inv-${invId}`);
    assert.equal(ok.errCode, 0);
    assert.equal(await s.statusOf(id), "PAID");
    const again = await s.webhookInv(invId, 300000, `inv-${invId}`);
    assert.equal(again.errCode, 0);
    assert.match(again.errMessage, /already processed/i);
    assert.equal((await s.fx.invoiceOf(id)).payments.length, 1);
    assert.notEqual((await s.webhookInv(987654321, 300000)).errCode, 0);
  } finally {
    await s.cleanup();
  }
});
