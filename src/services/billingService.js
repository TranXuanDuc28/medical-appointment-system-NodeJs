/**
 * HOÁ ĐƠN VÀ THANH TOÁN (v3 pha 5a): mọi tiền đi qua hoá đơn gắn với LƯỢT KHÁM, dù người bệnh đặt lịch hay vãng lai.
 *  - Hoàn thành lượt khám tự tạo hoá đơn UNPAID với dòng tiền khám (giá của bác sĩ); thuốc là các dòng MEDICINE (pha 5b: từ đơn thuốc có cấu trúc).
 *  - Hoá đơn có tổng = tổng các dòng (luôn tính lại trong giao dịch). Thanh toán = thêm một giao dịch và chuyển hoá đơn sang PAID.
 *  - Idempotent: cùng mã giao dịch cổng (gateway_ref UNIQUE) hoặc hoá đơn đã PAID thì 'duplicate', không ghi thêm.
 * Các hàm nhận \`t\` (giao dịch) để dùng chung giao dịch với lượt khám khi hoàn thành.
 */
const db = require("../models");
const { QueueError } = require("./queue/queueRules");
const { priceNumber } = require("../utils/doctorShapes");

const { Op } = db.Sequelize;
const DEFAULT_EXAM_FEE = 300000;
const METHODS = ["CASH", "TRANSFER", "CARD", "TRANSFER_QR"];
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const money = (v) => Math.max(0, Math.round(num(v)));

/** Giá khám của bác sĩ (theo mã giá trong hồ sơ), mặc định 300.000đ khi chưa cấu hình. */
const examFeeOf = async (doctorId, t) => {
  const prof = await db.DoctorProfile.findOne({ where: { doctorId }, attributes: ["priceId"], raw: true, transaction: t });
  const p = prof ? await priceNumber(prof.priceId) : null;
  return p && p > 0 ? Math.round(p) : DEFAULT_EXAM_FEE;
};

/** Tính lại tổng từ các dòng (trong giao dịch, khoá hoá đơn). */
const recalc = async (invoiceId, t) => {
  const [[row]] = await db.sequelize.query("SELECT COALESCE(SUM(line_total),0) AS total FROM invoice_items WHERE invoice_id = ?", { replacements: [invoiceId], transaction: t });
  await db.sequelize.query("UPDATE invoices SET total = ? WHERE id = ?", { replacements: [num(row.total), invoiceId], transaction: t });
  return num(row.total);
};

const insertItem = (invoiceId, it, t) =>
  db.InvoiceItem.create({ invoiceId, kind: it.kind, description: String(it.description).slice(0, 255), quantity: Math.max(1, Math.floor(num(it.quantity) || 1)), unitPrice: money(it.unitPrice) }, { transaction: t });

/**
 * Tạo hoá đơn cho lượt khám (idempotent: đã có thì trả về hoá đơn đó).
 * @param {{ visitId:number, doctorId:number, examFee?:number, medicines?:Array<{description:string, quantity?:number, unitPrice:number}> }} p
 */
const createInvoice = async ({ visitId, doctorId, examFee, medicines = [] }, t) => {
  const exist = await db.Invoice.findOne({ where: { visitId }, raw: false, transaction: t, lock: t ? t.LOCK.UPDATE : undefined });
  if (exist) return exist;
  const fee = examFee !== undefined && examFee !== null ? money(examFee) : await examFeeOf(doctorId, t);
  const invoice = await db.Invoice.create({ visitId, status: "UNPAID", total: 0, issuedAt: new Date() }, { transaction: t });
  await insertItem(invoice.id, { kind: "EXAM", description: "Khám bệnh", quantity: 1, unitPrice: fee }, t);
  for (const m of medicines) await insertItem(invoice.id, { kind: "MEDICINE", ...m }, t);
  await recalc(invoice.id, t);
  return db.Invoice.findOne({ where: { id: invoice.id }, raw: false, transaction: t });
};

const lockInvoice = (id, t) => db.Invoice.findOne({ where: { id }, raw: false, transaction: t, lock: t.LOCK.UPDATE });

/** Thay các dòng thuốc (chỉ khi chưa thanh toán) và tính lại tổng. */
const setMedicines = async (invoiceId, medicines, t) => {
  const inv = await lockInvoice(invoiceId, t);
  if (!inv) throw new QueueError("NOT_FOUND", "Không tìm thấy hoá đơn", 404);
  if (inv.status !== "UNPAID") throw new QueueError("INVOICE_CLOSED", "Hoá đơn đã thanh toán hoặc đã huỷ, không sửa được", 409);
  await db.InvoiceItem.destroy({ where: { invoiceId, kind: "MEDICINE" }, transaction: t });
  for (const m of medicines) await insertItem(invoiceId, { kind: "MEDICINE", ...m }, t);
  return recalc(invoiceId, t);
};

/** Đặt lại tiền khám (thu ngân/bác sĩ chỉnh trước khi thu); chỉ khi chưa thanh toán. */
const setExamFee = async (invoiceId, fee, t) => {
  const inv = await lockInvoice(invoiceId, t);
  if (!inv) throw new QueueError("NOT_FOUND", "Không tìm thấy hoá đơn", 404);
  if (inv.status !== "UNPAID") throw new QueueError("INVOICE_CLOSED", "Hoá đơn đã thanh toán hoặc đã huỷ, không sửa được", 409);
  const exam = await db.InvoiceItem.findOne({ where: { invoiceId, kind: "EXAM" }, raw: false, transaction: t });
  if (exam) await exam.update({ unitPrice: money(fee), quantity: 1 }, { transaction: t });
  else await insertItem(invoiceId, { kind: "EXAM", description: "Khám bệnh", quantity: 1, unitPrice: fee }, t);
  return recalc(invoiceId, t);
};

/**
 * Thu tiền một hoá đơn. Trả { status: 'ok'|'duplicate'|'not_found'|'invalid_state'|'no_invoice'|'amount_mismatch', ... }.
 *  - tiền mặt/thẻ/chuyển khoản tại quầy: ghi đúng tổng hoá đơn (nhân viên không thu thiếu)
 *  - cổng thanh toán (gatewayRef): số tiền thực nhận phải >= tổng hoá đơn, ghi đúng số thực nhận
 */
const payInvoice = async ({ invoiceId, method = "CASH", amount, cashier, gatewayRef, paidAt, note }, outerT) => {
  const run = async (t) => {
    const inv = await lockInvoice(invoiceId, t);
    if (!inv) return { status: "not_found" };
    const ref = gatewayRef ? String(gatewayRef).slice(0, 64) : null;
    if (ref && (await db.Payment.count({ where: { gatewayRef: ref }, transaction: t }))) return { status: "duplicate" };
    if (inv.status === "PAID") return { status: "duplicate" };
    if (inv.status !== "UNPAID") return { status: "invalid_state", current: inv.status };
    const total = num(inv.total);
    if (!(total > 0)) return { status: "no_invoice" };
    let paid = total;
    if (ref) { // cổng: số thực nhận
      paid = num(amount);
      if (paid < total) return { status: "amount_mismatch", expected: total, got: paid };
    } else if (amount !== undefined && amount !== null && num(amount) !== total) {
      return { status: "amount_mismatch", expected: total, got: num(amount) };
    }
    const payment = await db.Payment.create({
      invoiceId: inv.id, method: METHODS.includes(method) ? method : "CASH", amount: paid, paidAt: paidAt || new Date(),
      cashierName: cashier && cashier.name ? String(cashier.name).slice(0, 255) : null, cashierId: cashier && cashier.id ? cashier.id : null,
      gatewayRef: ref, note: note ? String(note).slice(0, 500) : null,
    }, { transaction: t });
    await inv.update({ status: "PAID" }, { transaction: t });
    return { status: "ok", invoiceId: Number(inv.id), visitId: Number(inv.visitId), total, paymentId: Number(payment.id), paidAt: payment.paidAt };
  };
  try {
    return outerT ? await run(outerT) : await db.sequelize.transaction(run);
  } catch (e) {
    if (e && e.name === "SequelizeUniqueConstraintError") return { status: "duplicate" }; // hai webhook song song cùng gatewayRef
    throw e;
  }
};

/** Hoá đơn (kèm dòng, giao dịch) của một lượt khám / lịch hẹn. */
const invoiceOfVisit = (visitId, t) => db.Invoice.findOne({ where: { visitId }, include: [{ model: db.InvoiceItem, as: "items" }, { model: db.Payment, as: "payments" }], raw: false, transaction: t });
const invoiceOfAppointment = async (appointmentId, t) => {
  const v = await db.Visit.findOne({ where: { bookingId: appointmentId }, attributes: ["id"], raw: true, transaction: t });
  return v ? invoiceOfVisit(v.id, t) : null;
};

/** Tổng tiền khám / tiền thuốc của hoá đơn (cho API cũ: examinationFee, medicineFee). */
const feeSplit = (items) => {
  const arr = (items || []).map((i) => (typeof i.get === "function" ? i.get({ plain: true }) : i));
  const sum = (f) => arr.filter(f).reduce((s, i) => s + num(i.quantity) * num(i.unitPrice), 0);
  return { examinationFee: sum((i) => i.kind !== "MEDICINE"), medicineFee: sum((i) => i.kind === "MEDICINE"), medicinesCount: arr.filter((i) => i.kind === "MEDICINE").length };
};

module.exports = { DEFAULT_EXAM_FEE, METHODS, examFeeOf, createInvoice, setMedicines, setExamFee, payInvoice, invoiceOfVisit, invoiceOfAppointment, feeSplit, recalc };
