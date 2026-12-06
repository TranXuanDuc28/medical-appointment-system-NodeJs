"use strict";
/**
 * QUÊN MẬT KHẨU: mỗi yêu cầu đặt lại là một token dùng một lần, hết hạn sau 30 phút.
 * Chỉ lưu BĂM SHA-256 của token (token thô chỉ nằm trong email) nên lộ DB cũng không dùng lại được.
 * Xoá tài khoản => xoá luôn token. Thuần cộng thêm, `down` chỉ bỏ bảng này.
 */
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`CREATE TABLE password_resets (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      user_id BIGINT UNSIGNED NOT NULL,
      token_hash CHAR(64) NOT NULL,
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      ip VARCHAR(64) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_pr_token (token_hash),
      KEY idx_pr_user (user_id, created_at),
      CONSTRAINT fk_pr_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query("DROP TABLE password_resets");
  },
};
