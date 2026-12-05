"use strict";
/**
 * DỜI LỊCH HẸN.
 *   appointments.reschedule_count : số lần đã dời (giới hạn số lần dời; nhắc hẹn dùng để đổi khoá chống gửi trùng sau khi dời giờ)
 *   appointment_reschedules       : nhật ký mỗi lần dời (từ ngày/giờ nào sang ngày/giờ nào, ai làm) để truy vết và đối soát
 * Thuần cộng thêm; `down` bỏ cả hai.
 */
module.exports = {
  up: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE appointments ADD COLUMN reschedule_count TINYINT UNSIGNED NOT NULL DEFAULT 0");
    await q(`CREATE TABLE appointment_reschedules (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      appointment_id BIGINT UNSIGNED NOT NULL,
      from_date DATE NOT NULL,
      from_time VARCHAR(32) NOT NULL,
      to_date DATE NOT NULL,
      to_time VARCHAR(32) NOT NULL,
      by_user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_ar_appointment (appointment_id, created_at),
      CONSTRAINT fk_ar_appointment FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE CASCADE,
      CONSTRAINT fk_ar_user FOREIGN KEY (by_user_id) REFERENCES users (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  },
  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("DROP TABLE appointment_reschedules");
    await q("ALTER TABLE appointments DROP COLUMN reschedule_count");
  },
};
