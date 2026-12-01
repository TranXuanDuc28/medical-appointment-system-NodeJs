/**
 * THU TIỀN CHO BỆNH NHÂN VÃNG LAI.
 * Bệnh nhân đặt lịch được thu qua luồng cũ (lịch hẹn S3 -> S6 -> S5, có đơn thuốc). Bệnh nhân vãng lai không có lịch hẹn
 * nên hoá đơn gắn với VÉ hàng đợi (payments.queue_ticket_id). Quy tắc:
 *  - chỉ vé vãng lai đã khám xong (COMPLETED); vé đặt lịch đi theo luồng cũ (NOT_ALLOWED)
 *  - mỗi vé một hoá đơn (ALREADY nếu thu lần hai); thu tại quầy nên ghi đã thanh toán ngay
 *  - số tiền gợi ý = giá khám của bác sĩ, thu ngân chỉnh được; quyền payment:confirm (xem: payment:read)
 */
const db = require("../../models");
const { QueueError } = require("./queueRules");
const { todayDate } = require("../../utils/dateKey");
const { priceNumber } = require("../../utils/legacyDoctor");

const { Op } = db.Sequelize;
const has = (actor, perm) => !!(actor && actor.permissions && actor.permissions.has(perm));
const forbid = () => new QueueError("FORBIDDEN", "Bạn không có quyền thực hiện thao tác này", 403);
const METHODS = ["CASH", "TRANSFER", "CARD"];

const ticketInclude = () => [
  { model: db.Room, as: "room", attributes: ["id", "code", "name"] },
  { model: db.User, as: "doctor", attributes: ["id", "firstName", "lastName"] },
  { model: db.Patient, as: "profile", attributes: ["fullName", "phoneNumber"], required: false },
];

/** Vé vãng lai đã khám xong của một ngày, kèm hoá đơn (nếu đã thu) và số tiền gợi ý. Chưa thu xếp trước. */
const listWalkInBills = async ({ date, actor }) => {
  if (!has(actor, "payment:read")) throw forbid();
  const ticketDate = date || todayDate();
  const rows = await db.Visit.findAll({
    where: { ticketDate, source: "WALK_IN", status: "COMPLETED" }, include: ticketInclude(), order: [["finishedAt", "ASC"], ["id", "ASC"]], raw: false,
  }).then((r) => r.map((x) => x.get({ plain: true })));
  const ids = rows.map((t) => t.id);
  const pays = ids.length ? await db.Payment.findAll({ where: { queueTicketId: { [Op.in]: ids } }, raw: true }) : [];
  const payOf = new Map(pays.map((p) => [Number(p.queueTicketId), p]));
  const profiles = await db.DoctorProfile.findAll({ where: { doctorId: { [Op.in]: [...new Set(rows.map((t) => Number(t.doctorId)))] } }, attributes: ["doctorId", "priceId"], raw: true });
  const priceCode = new Map(profiles.map((p) => [Number(p.doctorId), p.priceId]));
  const out = [];
  for (const t of rows) {
    const pay = payOf.get(Number(t.id));
    out.push({
      ticketId: Number(t.id), displayNo: t.displayNo, patientName: t.profile ? t.profile.fullName : null, phone: (t.profile && t.profile.phoneNumber) || null,
      room: t.room ? { id: Number(t.room.id), name: t.room.name } : null,
      doctorName: t.doctor ? `${t.doctor.firstName} ${t.doctor.lastName}`.trim() : null,
      finishedAt: t.finishedAt,
      paid: !!(pay && pay.paidAt),
      amount: pay ? Number(pay.amount) : null, paymentMethod: pay ? pay.paymentMethod : null, paidAt: pay ? pay.paidAt : null, cashier: pay ? pay.cashier : null,
      suggestedAmount: pay ? null : await priceNumber(priceCode.get(Number(t.doctorId))),
    });
  }
  out.sort((a, b) => Number(a.paid) - Number(b.paid)); // chưa thu lên đầu (giữ thứ tự khám trong từng nhóm)
  return { date: ticketDate, items: out, unpaid: out.filter((x) => !x.paid).length };
};

/** Thu tiền một vé vãng lai đã khám xong. */
const billWalkIn = async ({ ticketId, amount, method = "CASH", actor }) => {
  if (!has(actor, "payment:confirm")) throw forbid();
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0 || value > 1e9 || !Number.isInteger(value)) throw new QueueError("BAD_REQUEST", "Số tiền phải là số nguyên dương", 400);
  if (!METHODS.includes(method)) throw new QueueError("BAD_REQUEST", `Hình thức thanh toán không hợp lệ (${METHODS.join(", ")})`, 400);

  return db.sequelize.transaction(async (t) => {
    const ticket = await db.Visit.findOne({ where: { id: ticketId }, transaction: t, lock: t.LOCK.UPDATE, raw: true });
    if (!ticket) throw new QueueError("NOT_FOUND", "Không tìm thấy vé", 404);
    if (ticket.source !== "WALK_IN" || ticket.bookingId) throw new QueueError("NOT_ALLOWED", "Vé đặt lịch được thu qua luồng thanh toán lịch hẹn, không thu ở đây", 409);
    if (ticket.status !== "COMPLETED") throw new QueueError("INVALID_TRANSITION", "Chỉ thu tiền sau khi bệnh nhân đã khám xong", 409);
    if (await db.Payment.count({ where: { queueTicketId: ticket.id }, transaction: t })) throw new QueueError("ALREADY", "Vé này đã được thu tiền", 409);
    const who = await db.User.findOne({ where: { id: actor.id }, attributes: ["firstName", "lastName"], raw: true, transaction: t });
    const payment = await db.Payment.create({
      queueTicketId: ticket.id, cashier: who ? `${who.firstName || ""} ${who.lastName || ""}`.trim() : null, amount: value, paymentMethod: method, paidAt: new Date(),
      description: JSON.stringify({ examinationFee: value, totalFee: value, walkIn: true, displayNo: ticket.displayNo }),
    }, { transaction: t });
    return { paymentId: Number(payment.id), ticketId: Number(ticket.id), displayNo: ticket.displayNo, amount: value, paymentMethod: method, paidAt: payment.paidAt };
  });
};

module.exports = { listWalkInBills, billWalkIn, METHODS };
