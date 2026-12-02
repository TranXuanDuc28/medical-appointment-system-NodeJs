"use strict";
/**
 * V3 PHA 6c — BỎ MÃ TRẠNG THÁI CŨ S1–S6 khỏi danh mục reference_codes (type = 'STATUS').
 * Từ pha 3 lịch hẹn dùng trạng thái chữ (HELD/CONFIRMED/FULFILLED/CANCELLED/EXPIRED/NO_SHOW) và hoá đơn có trạng thái riêng
 * (UNPAID/PAID/VOID); không bảng nào còn khoá ngoại tới các mã này, API không còn trả/nhận chúng (pha 6c).
 * `down` chèn lại đúng 6 dòng gốc (cùng sort_order); id tự tăng có thể khác.
 */
const ROWS = [
  ["S1", "Lịch hẹn mới", "New", 1],
  ["S2", "Đã xác nhận", "Confirmed", 2],
  ["S3", "Đã khám xong", "Done", 3],
  ["S4", "Đã hủy", "Cancel", 4],
  ["S5", "Đã thanh toán", "Paid", 5],
  ["S6", "Chưa thanh toán", "UnPaid", 6],
];

module.exports = {
  up: async (queryInterface) => {
    const q = (sql, o) => queryInterface.sequelize.query(sql, o);
    const [[inUse]] = await q(`SELECT COUNT(*) n FROM information_schema.key_column_usage
      WHERE table_schema = DATABASE() AND referenced_table_name = 'reference_codes' AND column_name IN ('status_code', 'status_id')`);
    if (Number(inUse.n) > 0) throw new Error("Còn khoá ngoại trỏ tới mã trạng thái cũ; không xoá được");
    const [res] = await q("DELETE FROM reference_codes WHERE type = 'STATUS'");
    console.log(`[migration] đã bỏ mã trạng thái cũ S1–S6 (${res && res.affectedRows !== undefined ? res.affectedRows : "?"} dòng)`);
  },

  down: async (queryInterface) => {
    for (const [code, vi, en, sort] of ROWS) {
      await queryInterface.sequelize.query(
        "INSERT IGNORE INTO reference_codes (type, code, label_vi, label_en, sort_order) VALUES ('STATUS', ?, ?, ?, ?)",
        { replacements: [code, vi, en, sort] }
      );
    }
  },
};
