/**
 * Dọn dữ liệu cho test/script (KHÔNG dùng trong luồng chạy thật).
 * Bệnh nhân (patients) do test tạo — gồm cả người vãng lai không có tài khoản — không bị xoá theo người dùng,
 * nên sau khi xoá vé/lịch hẹn/người dùng test, xoá nốt những bệnh nhân "mồ côi": không tài khoản, không vé, không lịch hẹn, không bệnh án.
 */
const dropOrphanPatients = (db) =>
  db.sequelize.query(`DELETE p FROM patients p
      LEFT JOIN account_patients a ON a.patient_id = p.id
      LEFT JOIN queue_tickets t ON t.patient_profile_id = p.id
      LEFT JOIN bookings b ON b.patient_profile_id = p.id
      LEFT JOIN medical_records m ON m.patient_profile_id = p.id
     WHERE a.id IS NULL AND t.id IS NULL AND b.id IS NULL AND m.id IS NULL`);

module.exports = { dropOrphanPatients };
