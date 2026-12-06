"use strict";
/**
 * ĐÁNH GIÁ SAU KHÁM: mỗi lượt khám đã hoàn thành có tối đa MỘT đánh giá của người đặt lịch.
 *   rating        : hài lòng chung 1–5 (bắt buộc)
 *   wait_rating   : hài lòng về thời gian chờ 1–5 (tuỳ chọn)
 *   doctor_rating : hài lòng về bác sĩ 1–5 (tuỳ chọn)
 *   comment       : góp ý tự do (tối đa 1000 ký tự)
 * Xoá lượt khám => xoá đánh giá; xoá tài khoản => giữ đánh giá (user_id về NULL) để số liệu không đổi.
 * Thuần cộng thêm, `down` chỉ bỏ bảng này.
 */
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`CREATE TABLE visit_feedback (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      visit_id BIGINT UNSIGNED NOT NULL,
      user_id BIGINT UNSIGNED NULL,
      doctor_id BIGINT UNSIGNED NOT NULL,
      rating TINYINT UNSIGNED NOT NULL,
      wait_rating TINYINT UNSIGNED NULL,
      doctor_rating TINYINT UNSIGNED NULL,
      comment VARCHAR(1000) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_vf_visit (visit_id),
      KEY idx_vf_doctor (doctor_id, created_at),
      KEY idx_vf_created (created_at),
      CONSTRAINT chk_vf_rating CHECK (rating BETWEEN 1 AND 5),
      CONSTRAINT chk_vf_wait CHECK (wait_rating IS NULL OR wait_rating BETWEEN 1 AND 5),
      CONSTRAINT chk_vf_doctor CHECK (doctor_rating IS NULL OR doctor_rating BETWEEN 1 AND 5),
      CONSTRAINT fk_vf_visit FOREIGN KEY (visit_id) REFERENCES visits (id) ON DELETE CASCADE,
      CONSTRAINT fk_vf_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
      CONSTRAINT fk_vf_doctor FOREIGN KEY (doctor_id) REFERENCES users (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query("DROP TABLE visit_feedback");
  },
};
