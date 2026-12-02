/**
 * Dữ liệu thử cho luồng thu tiền (v3 pha 5a): lượt khám ĐÃ HOÀN THÀNH + hoá đơn của một lịch hẹn, và dọn dẹp.
 * Hoá đơn gắn với lượt khám (visits) nên cần phòng + người bệnh; mỗi bộ fixture tự tạo một phòng riêng để số thứ tự không đụng nhau.
 */
const billing = require("../../src/services/billingService");

module.exports = (db) => {
  const undo = { rooms: [], visits: [] };
  let room = null;
  let seq = 0;

  const ensureRoom = async (doctorId) => {
    if (room) return room;
    const prof = await db.DoctorProfile.findOne({ where: { doctorId }, attributes: ["clinicId", "specialtyId"], raw: true });
    room = await db.Room.create({ clinicId: prof.clinicId, specialtyId: prof.specialtyId, code: `BL${Date.now() % 1e6}`.slice(0, 8), name: "Phòng thử thu tiền", floor: "9", isActive: true });
    undo.rooms.push(room.id);
    return room;
  };

  /**
   * Hoàn thành lượt khám cho lịch hẹn đã có (appointment: { id, doctorId, workDate }), lập hoá đơn.
   * @param {{ exam?: number, medicines?: number[], paid?: boolean, cashier?: string }} o  medicines = đơn giá từng thuốc
   */
  const finishWithInvoice = async (appointment, { exam = 300000, medicines = [], paid = false, cashier = "Thu Ngân Test" } = {}) => {
    seq += 1;
    const r = await ensureRoom(appointment.doctorId);
    const patient = await db.Patient.create({ fullName: `Bệnh nhân thu tiền ${seq}` });
    const now = new Date();
    const visit = await db.Visit.create({
      bookingId: appointment.id, roomId: r.id, doctorId: appointment.doctorId, patientProfileId: patient.id, ticketDate: appointment.workDate, shift: "MORNING", seq,
      displayNo: `${r.code}-${String(seq).padStart(3, "0")}`, source: "APPOINTMENT", priority: "NORMAL", status: "COMPLETED",
      checkInAt: now, startedAt: now, finishedAt: now, callCount: 1, postponedCount: 0, sortAt: now,
    });
    undo.visits.push(visit.id);
    const invoice = await billing.createInvoice({ visitId: visit.id, doctorId: appointment.doctorId, examFee: exam, medicines: medicines.map((p, i) => ({ description: `Thuốc ${i + 1}`, quantity: 1, unitPrice: p })) });
    if (paid) await billing.payInvoice({ invoiceId: invoice.id, method: "CASH", cashier: { name: cashier } });
    return { visitId: Number(visit.id), invoiceId: Number(invoice.id) };
  };

  const invoiceOf = (appointmentId) => billing.invoiceOfAppointment(appointmentId).then((i) => (i ? i.get({ plain: true }) : null));

  const cleanup = async () => {
    if (undo.visits.length) {
      const invs = await db.Invoice.findAll({ where: { visitId: undo.visits }, attributes: ["id"], raw: true });
      const ids = invs.map((i) => i.id);
      if (ids.length) {
        await db.Payment.destroy({ where: { invoiceId: ids } });
        await db.InvoiceItem.destroy({ where: { invoiceId: ids } });
        await db.Invoice.destroy({ where: { id: ids } });
      }
      await db.Encounter.destroy({ where: { visitId: undo.visits } });
      await db.QueueEvent.destroy({ where: { ticketId: undo.visits } });
      await db.Visit.destroy({ where: { id: undo.visits } });
    }
    if (undo.rooms.length) await db.Room.destroy({ where: { id: undo.rooms } });
  };

  return { finishWithInvoice, invoiceOf, cleanup };
};
