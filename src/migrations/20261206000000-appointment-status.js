"use strict";

/**
 * V3 – PHA 3a: trạng thái lịch hẹn theo vòng đời riêng.
 * Trước: bookings.status_code (S1–S6) trộn đặt lịch + khám + thu tiền, khoá ngoại tới reference_codes.
 * Sau:   status ENUM(HELD, CONFIRMED, FULFILLED, CANCELLED, EXPIRED, NO_SHOW)  +  billing_stage ENUM(NONE, EXAMINED, UNPAID, PAID)
 *        (billing_stage là cột TẠM cho luồng thu tiền cũ, bỏ ở pha 5 khi có hoá đơn).
 * Ánh xạ: S1→HELD · S2→CONFIRMED · S3→FULFILLED/EXAMINED · S6→FULFILLED/UNPAID · S5→FULFILLED/PAID
 *         S4→CANCELLED, trừ lý do HOLD_EXPIRED→EXPIRED và NO_SHOW→NO_SHOW.
 * Cột sinh holder_flag (S1,S2,S3,S5,S6) → holds_slot (HELD, CONFIRMED, FULFILLED); khoá "một bệnh nhân không giữ hai lịch cùng khung giờ" giữ nguyên ý nghĩa.
 * Hoàn tác được (down): S4 chung cho CANCELLED/EXPIRED/NO_SHOW (lý do huỷ vẫn nằm ở cancel_reason).
 */
module.exports = {
  up: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`ALTER TABLE bookings
      ADD COLUMN status ENUM('HELD','CONFIRMED','FULFILLED','CANCELLED','EXPIRED','NO_SHOW') NOT NULL DEFAULT 'HELD' AFTER status_code,
      ADD COLUMN billing_stage ENUM('NONE','EXAMINED','UNPAID','PAID') NOT NULL DEFAULT 'NONE' AFTER status`);
    await q(`UPDATE bookings SET
      status = CASE status_code
        WHEN 'S1' THEN 'HELD' WHEN 'S2' THEN 'CONFIRMED'
        WHEN 'S4' THEN CASE cancel_reason WHEN 'HOLD_EXPIRED' THEN 'EXPIRED' WHEN 'NO_SHOW' THEN 'NO_SHOW' ELSE 'CANCELLED' END
        ELSE 'FULFILLED' END,
      billing_stage = CASE status_code WHEN 'S3' THEN 'EXAMINED' WHEN 'S6' THEN 'UNPAID' WHEN 'S5' THEN 'PAID' ELSE 'NONE' END`);

    await q("ALTER TABLE bookings DROP FOREIGN KEY fk_bookings_status");
    await q("ALTER TABLE bookings DROP INDEX uq_bookings_patient_slot");
    await q("ALTER TABLE bookings DROP INDEX idx_bookings_doctor_day");
    await q("ALTER TABLE bookings DROP INDEX idx_bookings_hold");
    await q("ALTER TABLE bookings DROP COLUMN holder_flag, DROP COLUMN status_code");

    await q(`ALTER TABLE bookings ADD COLUMN holds_slot TINYINT GENERATED ALWAYS AS (IF(status IN ('HELD','CONFIRMED','FULFILLED'), 1, NULL)) STORED`);
    await q("ALTER TABLE bookings ADD UNIQUE KEY uq_bookings_patient_slot (patient_id, work_date, time_code, holds_slot) COMMENT 'Một bệnh nhân không giữ 2 lịch cùng khung giờ'");
    await q("ALTER TABLE bookings ADD KEY idx_bookings_doctor_day (doctor_id, work_date, status)");
    await q("ALTER TABLE bookings ADD KEY idx_bookings_hold (status, hold_expires_at)");
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE bookings ADD COLUMN status_code VARCHAR(32) NOT NULL DEFAULT 'S1' AFTER patient_profile_id");
    await q(`UPDATE bookings SET status_code = CASE status
      WHEN 'HELD' THEN 'S1' WHEN 'CONFIRMED' THEN 'S2'
      WHEN 'FULFILLED' THEN CASE billing_stage WHEN 'PAID' THEN 'S5' WHEN 'UNPAID' THEN 'S6' ELSE 'S3' END
      ELSE 'S4' END`);
    await q("ALTER TABLE bookings DROP INDEX uq_bookings_patient_slot");
    await q("ALTER TABLE bookings DROP INDEX idx_bookings_doctor_day");
    await q("ALTER TABLE bookings DROP INDEX idx_bookings_hold");
    await q("ALTER TABLE bookings DROP COLUMN holds_slot, DROP COLUMN status, DROP COLUMN billing_stage");
    await q("ALTER TABLE bookings ADD COLUMN holder_flag TINYINT GENERATED ALWAYS AS (IF(status_code IN ('S1','S2','S3','S5','S6'), 1, NULL)) STORED");
    await q("ALTER TABLE bookings ADD UNIQUE KEY uq_bookings_patient_slot (patient_id, work_date, time_code, holder_flag) COMMENT 'Một bệnh nhân không giữ 2 lịch cùng khung giờ'");
    await q("ALTER TABLE bookings ADD KEY idx_bookings_doctor_day (doctor_id, work_date, status_code)");
    await q("ALTER TABLE bookings ADD KEY idx_bookings_hold (status_code, hold_expires_at)");
    await q("ALTER TABLE bookings ADD CONSTRAINT fk_bookings_status FOREIGN KEY (status_code) REFERENCES reference_codes (code) ON UPDATE RESTRICT");
  },
};
