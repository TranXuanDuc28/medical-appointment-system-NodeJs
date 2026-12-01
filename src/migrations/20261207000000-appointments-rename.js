"use strict";

/**
 * V3 – PHA 3b: đổi tên theo đúng mô hình đích.
 *   bookings                      -> appointments
 *   appointments.patient_id       -> booked_by_user_id   (tài khoản đặt lịch; trước đây tên dễ nhầm với "người bệnh")
 *   appointments.patient_profile_id -> patient_id        (người được khám, bảng patients — pha 1)
 * Đổi tên chỉ mục (uq_/idx_ bookings -> appointments) và khoá ngoại (fk_bookings_* -> fk_appointments_*).
 * KHÔNG đổi (sẽ biến mất ở pha sau): cột booking_id của queue_tickets (-> visits.appointment_id, pha 4),
 * medical_records và payments (-> encounters / invoices, pha 5); các khoá ngoại fk_qt_booking / fk_mr_booking / fk_payments_booking
 * tự trỏ theo bảng mới.
 * Hoàn tác được (down). Dữ liệu không đổi: chỉ đổi tên.
 */
const INDEXES = [
  ["uq_bookings_code", "uq_appointments_code"],
  ["uq_bookings_confirm_token", "uq_appointments_confirm_token"],
  ["uq_bookings_patient_slot", "uq_appointments_booker_slot"],
  ["idx_bookings_doctor_day", "idx_appointments_doctor_day"],
  ["idx_bookings_patient", "idx_appointments_booker"],
  ["idx_bookings_hold", "idx_appointments_hold"],
  ["idx_bookings_profile", "idx_appointments_patient"],
];

module.exports = {
  up: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    // Gỡ 3 khoá ngoại của chính bảng trước khi đổi tên cột để dựng lại với tên mới
    await q("ALTER TABLE bookings DROP FOREIGN KEY fk_bookings_slot");
    await q("ALTER TABLE bookings DROP FOREIGN KEY fk_bookings_patient");
    await q("ALTER TABLE bookings DROP FOREIGN KEY fk_bookings_profile");
    await q("RENAME TABLE bookings TO appointments");
    await q("ALTER TABLE appointments RENAME COLUMN patient_id TO booked_by_user_id, RENAME COLUMN patient_profile_id TO patient_id");
    for (const [from, to] of INDEXES) await q(`ALTER TABLE appointments RENAME INDEX ${from} TO ${to}`);
    await q("ALTER TABLE appointments RENAME INDEX fk_bookings_slot TO idx_appointments_slot"); // chỉ mục tự sinh cho khoá ngoại slot
    await q("ALTER TABLE appointments ADD CONSTRAINT fk_appointments_slot FOREIGN KEY (doctor_id, work_date, time_code) REFERENCES schedules (doctor_id, work_date, time_code) ON UPDATE CASCADE ON DELETE RESTRICT");
    await q("ALTER TABLE appointments ADD CONSTRAINT fk_appointments_booked_by FOREIGN KEY (booked_by_user_id) REFERENCES users (id) ON DELETE RESTRICT");
    await q("ALTER TABLE appointments ADD CONSTRAINT fk_appointments_patient FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE SET NULL");
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE appointments DROP FOREIGN KEY fk_appointments_slot");
    await q("ALTER TABLE appointments DROP FOREIGN KEY fk_appointments_booked_by");
    await q("ALTER TABLE appointments DROP FOREIGN KEY fk_appointments_patient");
    await q("ALTER TABLE appointments RENAME INDEX idx_appointments_slot TO fk_bookings_slot");
    for (const [from, to] of INDEXES) await q(`ALTER TABLE appointments RENAME INDEX ${to} TO ${from}`);
    await q("ALTER TABLE appointments RENAME COLUMN patient_id TO patient_profile_id, RENAME COLUMN booked_by_user_id TO patient_id");
    await q("RENAME TABLE appointments TO bookings");
    await q("ALTER TABLE bookings ADD CONSTRAINT fk_bookings_slot FOREIGN KEY (doctor_id, work_date, time_code) REFERENCES schedules (doctor_id, work_date, time_code) ON UPDATE CASCADE ON DELETE RESTRICT");
    await q("ALTER TABLE bookings ADD CONSTRAINT fk_bookings_patient FOREIGN KEY (patient_id) REFERENCES users (id) ON DELETE RESTRICT");
    await q("ALTER TABLE bookings ADD CONSTRAINT fk_bookings_profile FOREIGN KEY (patient_profile_id) REFERENCES patients (id) ON DELETE SET NULL");
  },
};
