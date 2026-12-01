"use strict";

/**
 * Hoá đơn cho bệnh nhân VÃNG LAI: vé vãng lai không có lịch hẹn nên trước đây không có chỗ ghi thanh toán
 * (payments.booking_id NOT NULL) và quầy thu ngân không thu tiền được cho họ.
 *  - booking_id cho phép NULL
 *  - thêm queue_ticket_id (UNIQUE, FK -> queue_tickets, RESTRICT): mỗi vé vãng lai tối đa 1 hoá đơn
 *  - CHECK: hoá đơn phải gắn với lịch hẹn HOẶC vé hàng đợi
 * Luồng cũ (theo booking_id) không đổi.
 */
module.exports = {
  up: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE payments MODIFY booking_id BIGINT UNSIGNED NULL");
    await q("ALTER TABLE payments ADD COLUMN queue_ticket_id BIGINT UNSIGNED NULL AFTER booking_id");
    await q("ALTER TABLE payments ADD UNIQUE KEY uq_payments_ticket (queue_ticket_id)");
    await q("ALTER TABLE payments ADD CONSTRAINT fk_payments_ticket FOREIGN KEY (queue_ticket_id) REFERENCES queue_tickets (id) ON DELETE RESTRICT");
    await q("ALTER TABLE payments ADD CONSTRAINT chk_payments_subject CHECK (booking_id IS NOT NULL OR queue_ticket_id IS NOT NULL)");
  },
  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE payments DROP CONSTRAINT chk_payments_subject");
    await q("ALTER TABLE payments DROP FOREIGN KEY fk_payments_ticket");
    await q("DELETE FROM payments WHERE booking_id IS NULL");
    await q("ALTER TABLE payments DROP KEY uq_payments_ticket, DROP COLUMN queue_ticket_id");
    await q("ALTER TABLE payments MODIFY booking_id BIGINT UNSIGNED NOT NULL");
  },
};
