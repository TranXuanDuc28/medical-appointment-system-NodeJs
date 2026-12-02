/**
 * Dọn dữ liệu cho test/script (KHÔNG dùng trong luồng chạy thật).
 * Bệnh nhân (patients) do test tạo — gồm cả người vãng lai không có tài khoản — không bị xoá theo người dùng,
 * nên sau khi xoá vé/lịch hẹn/người dùng test, xoá nốt những bệnh nhân "mồ côi": không tài khoản, không vé, không lịch hẹn, không bệnh án.
 */
const dropOrphanPatients = (db) =>
  db.sequelize.query(`DELETE p FROM patients p
      LEFT JOIN account_patients a ON a.patient_id = p.id
      LEFT JOIN visits t ON t.patient_id = p.id
      LEFT JOIN appointments b ON b.patient_id = p.id
     WHERE a.id IS NULL AND t.id IS NULL AND b.id IS NULL`);

/** Xoá bệnh án + giao dịch + dòng + hoá đơn của các lượt khám khớp \`where\` (hoá đơn/bệnh án tham chiếu lượt khám kiểu RESTRICT nên phải xoá trước khi xoá lượt khám). */
const dropInvoicesOfVisits = async (db, where) => {
  const visits = await db.Visit.findAll({ where, attributes: ["id"], raw: true });
  if (!visits.length) return;
  await db.Encounter.destroy({ where: { visitId: visits.map((v) => v.id) } }); // bệnh án tham chiếu lượt khám (RESTRICT); dòng thuốc xoá theo (CASCADE)
  const invs = (await db.Invoice.findAll({ where: { visitId: visits.map((v) => v.id) }, attributes: ["id"], raw: true })).map((i) => i.id);
  if (!invs.length) return;
  await db.Payment.destroy({ where: { invoiceId: invs } });
  await db.InvoiceItem.destroy({ where: { invoiceId: invs } });
  await db.Invoice.destroy({ where: { id: invs } });
};

module.exports = { dropOrphanPatients, dropInvoicesOfVisits };
