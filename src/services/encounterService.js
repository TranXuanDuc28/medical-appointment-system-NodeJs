/**
 * BỆNH ÁN CÓ CẤU TRÚC (v3 pha 5b): mỗi lượt khám tối đa một bệnh án (encounters) + các dòng đơn thuốc (prescription_items).
 * Thay cho medical_records với mô tả JSON. Các hàm nhận `t` (giao dịch) để dùng chung giao dịch với hoá đơn khi hoàn thành lượt khám.
 */
const db = require("../models");

const { Op } = db.Sequelize;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const clip = (v, n) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).slice(0, n));
const TEXT_MAX = 20000;

/**
 * Đơn thuốc từ giao diện (dạng {value,label,name,price,quantity,dosage,note,total}) hoặc dạng mới {medicineId,name,unitPrice,instruction}
 * -> các dòng chuẩn. Dùng chung cho bệnh án và hoá đơn để hai nơi luôn khớp số.
 */
const toLines = (prescription) =>
  (Array.isArray(prescription) ? prescription : [])
    .filter((m) => m && (m.name || m.label))
    .slice(0, 100)
    .map((m, i) => {
      const quantity = Math.max(1, Math.floor(num(m.quantity) || 1));
      const unitPrice = Math.max(0, Math.round(num(m.unitPrice !== undefined ? m.unitPrice : m.price) || num(m.total) / quantity));
      const med = Number(m.medicineId !== undefined ? m.medicineId : m.value);
      return {
        medicineId: Number.isSafeInteger(med) && med > 0 ? med : null,
        name: String(m.name || m.label).slice(0, 255), quantity, unitPrice,
        dosage: clip(m.dosage, 255), instruction: clip(m.instruction !== undefined ? m.instruction : m.note, 500), sortOrder: i,
      };
    });

/** Chỉ giữ medicine_id còn tồn tại trong danh mục (khoá ngoại), còn lại để NULL và vẫn lưu tên. */
const knownMedicines = async (lines, t) => {
  const ids = [...new Set(lines.map((l) => l.medicineId).filter(Boolean))];
  if (!ids.length) return lines;
  const found = new Set((await db.Medicine.findAll({ where: { id: { [Op.in]: ids } }, attributes: ["id"], raw: true, transaction: t })).map((m) => Number(m.id)));
  return lines.map((l) => ({ ...l, medicineId: l.medicineId && found.has(l.medicineId) ? l.medicineId : null }));
};

/**
 * Lưu (tạo hoặc cập nhật) bệnh án của lượt khám, thay toàn bộ dòng thuốc. Idempotent: gọi lại cùng dữ liệu không tạo trùng.
 * @param {{ visitId:number, doctorId:number, exam?:{diagnosis?,clinicalExam?,detailExam?,conclusion?,advice?,allergy?}, prescription?:Array, document?:string|Buffer }} p
 * `document` chỉ ghi khi có giá trị (không xoá PDF đã có khi lần này tạo PDF lỗi); `prescription` undefined = giữ nguyên các dòng thuốc.
 */
const saveEncounter = async ({ visitId, doctorId, exam = {}, prescription, document }, t) => {
  const values = {
    diagnosis: clip(exam.diagnosis, TEXT_MAX), clinicalExam: clip(exam.clinicalExam, TEXT_MAX), detailExam: clip(exam.detailExam, TEXT_MAX),
    conclusion: clip(exam.conclusion !== undefined ? exam.conclusion : exam.treatment, TEXT_MAX), advice: clip(exam.advice, TEXT_MAX), allergy: clip(exam.allergy, TEXT_MAX),
  };
  if (document) values.document = document;
  let enc = await db.Encounter.findOne({ where: { visitId }, raw: false, transaction: t, lock: t ? t.LOCK.UPDATE : undefined });
  if (enc) await enc.update({ ...values, doctorId }, { transaction: t });
  else enc = await db.Encounter.create({ visitId, doctorId, ...values }, { transaction: t });
  if (prescription !== undefined) {
    const lines = await knownMedicines(toLines(prescription), t);
    await db.PrescriptionItem.destroy({ where: { encounterId: enc.id }, transaction: t });
    if (lines.length) await db.PrescriptionItem.bulkCreate(lines.map((l) => ({ ...l, encounterId: enc.id })), { transaction: t });
  }
  return enc;
};

const encounterOfVisit = (visitId, t) =>
  db.Encounter.findOne({ where: { visitId }, include: [{ model: db.PrescriptionItem, as: "items" }], order: [[{ model: db.PrescriptionItem, as: "items" }, "sortOrder", "ASC"]], raw: false, transaction: t });

/** JSON mô tả theo dạng cũ của medical_records.description (giao diện/tài liệu cũ vẫn đọc được). */
const descriptionJson = (enc) => {
  const e = typeof enc.get === "function" ? enc.get({ plain: true }) : enc;
  const items = (e.items || []).slice().sort((a, b) => a.sortOrder - b.sortOrder);
  return JSON.stringify({
    diagnosis: e.diagnosis, clinicalExam: e.clinicalExam, detailExam: e.detailExam, treatment: e.conclusion, advice: e.advice, allergy: e.allergy,
    prescription: items.map((i) => ({ value: i.medicineId, label: i.name, name: i.name, price: num(i.unitPrice), quantity: i.quantity, dosage: i.dosage, note: i.instruction, total: num(i.unitPrice) * i.quantity })),
  });
};

/**
 * Lịch sử khám của một TÀI KHOẢN (người đặt lịch) theo hình dạng cũ của API: { id, patientId, doctorId, bookingId, description, files, createdAt, updatedAt, User }.
 * Gồm bệnh án của các lượt khám thuộc lịch hẹn do tài khoản đặt, và bệnh án cũ không gắn lịch hẹn nào (còn ở bảng lưu trữ legacy_medical_records).
 */
const historyOfAccount = async (userId) => {
  const encs = await db.Encounter.findAll({
    include: [
      { model: db.Visit, as: "visit", attributes: ["id", "bookingId"], required: true, include: [{ model: db.Appointment, as: "booking", attributes: ["id"], required: true, where: { bookedByUserId: userId } }] },
      { model: db.PrescriptionItem, as: "items" },
      { model: db.User, as: "doctorData", attributes: ["firstName", "lastName"] },
    ],
    order: [["createdAt", "DESC"], ["id", "DESC"]], raw: false,
  });
  const out = encs.map((e) => {
    const p = e.get({ plain: true });
    return { id: p.id, patientId: Number(userId), doctorId: p.doctorId, bookingId: p.visit.booking.id, description: descriptionJson(p), files: p.document ?? null, createdAt: p.createdAt, updatedAt: p.updatedAt, User: p.doctorData || null };
  });
  const [orphans] = await db.sequelize.query(
    `SELECT m.id, m.doctor_id, m.description, m.document, m.created_at, m.updated_at, u.first_name, u.last_name
       FROM legacy_medical_records m LEFT JOIN users u ON u.id = m.doctor_id WHERE m.booking_id IS NULL AND m.patient_id = ?`, { replacements: [userId] });
  for (const o of orphans) {
    out.push({ id: `legacy-${o.id}`, patientId: Number(userId), doctorId: o.doctor_id, bookingId: null, description: o.description, files: o.document ?? null, createdAt: o.created_at, updatedAt: o.updated_at, User: { firstName: o.first_name, lastName: o.last_name } });
  }
  return out.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
};

module.exports = { toLines, saveEncounter, encounterOfVisit, descriptionJson, historyOfAccount };
