"use strict";
/**
 * V3 PHA 6a — CẤU HÌNH VẬN HÀNH VÀ DỌN BẢNG LƯU TRỮ.
 *   app_settings : tham số hàng đợi trước đây nằm cứng trong code/biến môi trường (số lần gọi tối đa, tự đánh vắng, dời lượt, ân hạn,
 *                  mở cửa tự check-in, ngưỡng nhiệt phòng...). Mỗi dòng ghi đè một giá trị mặc định; không có dòng = dùng mặc định.
 *                  Có người sửa và thời điểm sửa; thay đổi còn vào nhật ký truy cập (AccessAuditLog).
 *   legacy_payments : bỏ bảng lưu trữ hoá đơn cũ (pha 5a đã đổ toàn bộ sang invoices/payments và đối chiếu từng đồng). KHÔNG khôi phục được dữ liệu
 *                  bằng `down` (chỉ dựng lại cấu trúc rỗng) — muốn quay lại phải nạp từ bản sao lưu trước pha 6.
 * Giữ legacy_medical_records: bệnh án cũ không gắn lịch hẹn nào không thể thành encounters (cần lượt khám) nên bảng này là nơi lưu chúng.
 */
module.exports = {
  up: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`CREATE TABLE app_settings (
      \`key\` VARCHAR(64) NOT NULL,
      value JSON NOT NULL,
      updated_by BIGINT UNSIGNED NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (\`key\`),
      CONSTRAINT fk_app_settings_user FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    const [[left]] = await q("SELECT COUNT(*) n FROM legacy_payments");
    const [[inv]] = await q("SELECT COUNT(*) n FROM invoices");
    console.log(`[migration] bỏ legacy_payments (${left.n} dòng lưu trữ; hiện có ${inv.n} hoá đơn)`);
    await q("DROP TABLE legacy_payments");
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    // Chỉ dựng lại cấu trúc (rỗng) của bảng lưu trữ; dữ liệu cũ nằm ở bản sao lưu và đã được đổ sang invoices ở pha 5a
    await q(`CREATE TABLE legacy_payments (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, booking_id BIGINT UNSIGNED NULL, queue_ticket_id BIGINT UNSIGNED NULL, cashier VARCHAR(255) NULL,
      amount DECIMAL(12,0) NOT NULL DEFAULT 0, payment_method VARCHAR(20) NULL, paid_at DATETIME NULL, gateway_ref VARCHAR(64) NULL, description TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await q("DROP TABLE app_settings");
  },
};
