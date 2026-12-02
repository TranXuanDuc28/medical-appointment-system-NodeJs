/**
 * THU NGÂN THEO HOÁ ĐƠN (v3 pha 5a). Trước đây chỉ bệnh nhân vãng lai được thu ở đây (và hoá đơn gắn với vé); nay MỌI lượt khám đã hoàn thành
 * có hoá đơn (tạo tự động khi hoàn thành) và thu ngân thu thẳng trên hoá đơn đó, dù người bệnh đặt lịch hay vãng lai.
 *  - quyền: xem payment:read, thu payment:confirm
 *  - thu tại quầy ghi đúng tổng hoá đơn; thu ngân có thể chỉnh tiền khám trước khi thu (số tiền nhập ≠ tổng thì điều chỉnh dòng tiền khám)
 *  - mỗi hoá đơn thu một lần (ALREADY)
 * Giữ nguyên hợp đồng API của màn "Thu tiền vãng lai" (listWalkInBills / billWalkIn).
 */
const db = require("../../models");
const billing = require("../billingService");
const { QueueError } = require("./queueRules");
const { todayDate } = require("../../utils/dateKey");

const has = (actor, perm) => !!(actor && actor.permissions && actor.permissions.has(perm));
const forbid = () => new QueueError("FORBIDDEN", "Bạn không có quyền thực hiện thao tác này", 403);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

const cashierOf = async (actor, t) => {
  const u = await db.User.findOne({ where: { id: actor.id }, attributes: ["firstName", "lastName"], raw: true, transaction: t });
  return { id: actor.id, name: u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() : null };
};

const viewOf = (v) => {
  const inv = v.invoice;
  const pays = inv.payments || [];
  const paid = inv.status === "PAID";
  const last = pays.length ? pays[pays.length - 1] : null;
  return {
    invoiceId: Number(inv.id), ticketId: Number(v.id), displayNo: v.displayNo, source: v.source,
    patientName: v.profile ? v.profile.fullName : null, phone: (v.profile && v.profile.phoneNumber) || null,
    room: v.room ? { id: Number(v.room.id), name: v.room.name } : null,
    doctorName: v.doctor ? `${v.doctor.firstName} ${v.doctor.lastName}`.trim() : null,
    finishedAt: v.finishedAt,
    status: inv.status, total: num(inv.total), paid,
    items: (inv.items || []).map((i) => ({ kind: i.kind, description: i.description, quantity: Number(i.quantity), unitPrice: num(i.unitPrice), lineTotal: num(i.quantity) * num(i.unitPrice) })),
    amount: paid ? pays.reduce((s, p) => s + num(p.amount), 0) : null,
    paymentMethod: last ? last.method : null, paidAt: last ? last.paidAt : null, cashier: last ? last.cashierName : null,
    suggestedAmount: paid ? null : num(inv.total),
  };
};

/** Hoá đơn của các lượt khám ĐÃ HOÀN THÀNH trong một ngày (tuỳ chọn lọc theo nguồn và trạng thái); chưa thu xếp trước. */
const listInvoices = async ({ date, status, source, actor }) => {
  if (!has(actor, "payment:read")) throw forbid();
  const visitDate = date || todayDate();
  const where = { ticketDate: visitDate, status: "COMPLETED", ...(source ? { source } : {}) };
  const rows = await db.Visit.findAll({
    where,
    include: [
      { model: db.Room, as: "room", attributes: ["id", "code", "name"] },
      { model: db.User, as: "doctor", attributes: ["id", "firstName", "lastName"] },
      { model: db.Patient, as: "profile", attributes: ["fullName", "phoneNumber"], required: false },
      { model: db.Invoice, as: "invoice", required: true, where: status ? { status } : undefined, include: [{ model: db.InvoiceItem, as: "items" }, { model: db.Payment, as: "payments" }] },
    ],
    order: [["finishedAt", "ASC"], ["id", "ASC"]], raw: false,
  }).then((r) => r.map((x) => x.get({ plain: true })));
  const out = rows.map(viewOf).sort((a, b) => Number(a.paid) - Number(b.paid)); // chưa thu lên đầu (giữ thứ tự khám trong từng nhóm)
  return { date: visitDate, items: out, unpaid: out.filter((x) => !x.paid).length };
};

/** Màn "Thu tiền vãng lai" (giữ hợp đồng cũ): chỉ lượt khám vãng lai. */
const listWalkInBills = (args) => listInvoices({ ...args, source: "WALK_IN" });

/** Thu hoá đơn theo mã hoá đơn. */
const payInvoiceByCashier = async ({ invoiceId, method = "CASH", amount, actor }) => {
  if (!has(actor, "payment:confirm")) throw forbid();
  if (!billing.METHODS.includes(method)) throw new QueueError("BAD_REQUEST", `Hình thức thanh toán không hợp lệ (${billing.METHODS.join(", ")})`, 400);
  return db.sequelize.transaction(async (t) => {
    const cashier = await cashierOf(actor, t);
    const inv = await db.Invoice.findOne({ where: { id: invoiceId }, raw: false, transaction: t, lock: t.LOCK.UPDATE });
    if (!inv) throw new QueueError("NOT_FOUND", "Không tìm thấy hoá đơn", 404);
    if (inv.status === "PAID") throw new QueueError("ALREADY", "Hoá đơn này đã được thu tiền", 409);
    if (inv.status !== "UNPAID") throw new QueueError("INVOICE_CLOSED", "Hoá đơn đã huỷ", 409);
    if (amount !== undefined && amount !== null) {
      const value = Number(amount);
      if (!Number.isFinite(value) || value <= 0 || value > 1e9 || !Number.isInteger(value)) throw new QueueError("BAD_REQUEST", "Số tiền phải là số nguyên dương", 400);
      if (value !== num(inv.total)) {
        // thu ngân chỉnh tiền khám: phần thuốc giữ nguyên
        const fees = billing.feeSplit(await db.InvoiceItem.findAll({ where: { invoiceId: inv.id }, raw: true, transaction: t }));
        if (value <= fees.medicineFee) throw new QueueError("BAD_REQUEST", "Số tiền thấp hơn tiền thuốc trên hoá đơn", 400);
        await billing.setExamFee(inv.id, value - fees.medicineFee, t);
      }
    }
    const r = await billing.payInvoice({ invoiceId: inv.id, method, cashier }, t);
    if (r.status !== "ok") throw new QueueError("INVALID_TRANSITION", `Không thu được hoá đơn (${r.status})`, 409);
    return { paymentId: r.paymentId, invoiceId: r.invoiceId, ticketId: r.visitId, amount: r.total, paymentMethod: method, paidAt: r.paidAt };
  });
};

/** Thu tiền theo lượt khám (giữ hợp đồng cũ của màn vãng lai): lượt khám phải đã hoàn thành. */
const billWalkIn = async ({ ticketId, amount, method = "CASH", actor }) => {
  if (!has(actor, "payment:confirm")) throw forbid();
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0 || value > 1e9 || !Number.isInteger(value)) throw new QueueError("BAD_REQUEST", "Số tiền phải là số nguyên dương", 400);
  if (!billing.METHODS.includes(method)) throw new QueueError("BAD_REQUEST", `Hình thức thanh toán không hợp lệ (${billing.METHODS.join(", ")})`, 400);
  const visit = await db.Visit.findOne({ where: { id: ticketId }, raw: true });
  if (!visit) throw new QueueError("NOT_FOUND", "Không tìm thấy vé", 404);
  if (visit.status !== "COMPLETED") throw new QueueError("INVALID_TRANSITION", "Chỉ thu tiền sau khi bệnh nhân đã khám xong", 409);
  const inv = await db.sequelize.transaction((t) => billing.createInvoice({ visitId: visit.id, doctorId: visit.doctorId }, t)); // lượt khám cũ chưa có hoá đơn thì lập ngay
  const r = await payInvoiceByCashier({ invoiceId: inv.id, method, amount: value, actor });
  return { ...r, displayNo: visit.displayNo };
};

module.exports = { listInvoices, listWalkInBills, payInvoiceByCashier, billWalkIn, METHODS: billing.METHODS };
