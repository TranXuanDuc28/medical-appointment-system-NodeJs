"use strict";

/**
 * V3 – PHA 4b: queue_tickets -> visits (lượt khám), đúng mô hình đích.
 *   bảng        queue_tickets -> visits
 *   cột         ticket_date -> visit_date · booking_id -> appointment_id · patient_profile_id -> patient_id
 *               queue_events.ticket_id -> visit_id · ai_predictions.ticket_id -> visit_id
 *   giá trị     status DONE -> COMPLETED (bỏ BOOKED/CHECKED_IN/POSTPONED chưa từng dùng)
 *               source BOOKED -> APPOINTMENT · priority ELDERLY -> PRIORITY
 *   bỏ cột      walk_in_name, walk_in_phone (đã chuyển sang bảng patients từ pha 1)
 *   ràng buộc   nguồn ↔ lịch hẹn: WALK_IN thì không có appointment_id, APPOINTMENT thì bắt buộc có; ưu tiên ↔ lý do (giữ từ 4a)
 * Không đổi: payments.queue_ticket_id (bị thay bằng hoá đơn ở pha 5).
 * Hoàn tác được (down): trả tên/giá trị cũ; tên + SĐT vãng lai điền lại từ patients (vãng lai) để vé cũ vẫn hiển thị.
 */
const FKS_DOWN = ["fk_visits_appointment", "fk_visits_room", "fk_visits_doctor", "fk_visits_patient", "fk_visits_reason", "fk_visits_triaged_by", "fk_visits_checked_in_by"];
const IDX = [
  ["uq_queue_seq", "uq_visits_seq"],
  ["uq_queue_booking", "uq_visits_appointment"],
  ["idx_queue_room_status", "idx_visits_room_status"],
  ["idx_queue_doctor", "idx_visits_doctor"],
  ["idx_queue_order", "idx_visits_order"],
];
const ADD_FKS_UP = [
  "ALTER TABLE visits ADD CONSTRAINT fk_visits_appointment FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE RESTRICT",
  "ALTER TABLE visits ADD CONSTRAINT fk_visits_room FOREIGN KEY (room_id) REFERENCES rooms (id) ON DELETE RESTRICT",
  "ALTER TABLE visits ADD CONSTRAINT fk_visits_doctor FOREIGN KEY (doctor_id) REFERENCES users (id) ON DELETE RESTRICT",
  "ALTER TABLE visits ADD CONSTRAINT fk_visits_patient FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE RESTRICT",
  "ALTER TABLE visits ADD CONSTRAINT fk_visits_reason FOREIGN KEY (priority_reason_code) REFERENCES priority_reasons (code) ON DELETE RESTRICT",
  "ALTER TABLE visits ADD CONSTRAINT fk_visits_triaged_by FOREIGN KEY (triaged_by) REFERENCES users (id) ON DELETE SET NULL",
  "ALTER TABLE visits ADD CONSTRAINT fk_visits_checked_in_by FOREIGN KEY (checked_in_by) REFERENCES users (id) ON DELETE SET NULL",
];

module.exports = {
  up: async (queryInterface) => {
    const q = (sql, opts) => queryInterface.sequelize.query(sql, opts);
    const [[{ bad }]] = await q("SELECT COUNT(*) AS bad FROM queue_tickets WHERE status IN ('BOOKED','CHECKED_IN','POSTPONED')");
    if (Number(bad) > 0) throw new Error(`Còn ${bad} vé ở trạng thái không dùng nữa (BOOKED/CHECKED_IN/POSTPONED) — dừng di chuyển`);

    await q("ALTER TABLE queue_tickets DROP CONSTRAINT chk_queue_identity");
    await q("ALTER TABLE queue_tickets DROP CONSTRAINT chk_qt_priority_reason");

    // Giá trị liệt kê: thêm giá trị mới -> đổi dữ liệu -> bỏ giá trị cũ
    await q("ALTER TABLE queue_tickets MODIFY status ENUM('BOOKED','CHECKED_IN','WAITING','CALLED','IN_PROGRESS','DONE','COMPLETED','NO_SHOW','CANCELLED','POSTPONED') NOT NULL DEFAULT 'WAITING'");
    await q("UPDATE queue_tickets SET status = 'COMPLETED' WHERE status = 'DONE'");
    await q("ALTER TABLE queue_tickets MODIFY status ENUM('WAITING','CALLED','IN_PROGRESS','COMPLETED','NO_SHOW','CANCELLED') NOT NULL DEFAULT 'WAITING'");
    await q("ALTER TABLE queue_tickets MODIFY source ENUM('BOOKED','APPOINTMENT','WALK_IN') NOT NULL DEFAULT 'APPOINTMENT'");
    await q("UPDATE queue_tickets SET source = 'APPOINTMENT' WHERE source = 'BOOKED'");
    await q("ALTER TABLE queue_tickets MODIFY source ENUM('APPOINTMENT','WALK_IN') NOT NULL DEFAULT 'APPOINTMENT'");
    await q("ALTER TABLE queue_tickets MODIFY priority ENUM('NORMAL','ELDERLY','PRIORITY','EMERGENCY') NOT NULL DEFAULT 'NORMAL'");
    await q("UPDATE queue_tickets SET priority = 'PRIORITY' WHERE priority = 'ELDERLY'");
    await q("ALTER TABLE queue_tickets MODIFY priority ENUM('NORMAL','PRIORITY','EMERGENCY') NOT NULL DEFAULT 'NORMAL'");

    await q("ALTER TABLE queue_tickets DROP COLUMN walk_in_name, DROP COLUMN walk_in_phone");

    // Gỡ khoá ngoại cũ, đổi tên bảng/cột/chỉ mục, dựng lại khoá ngoại với tên mới
    for (const fk of ["fk_qt_booking", "fk_qt_room", "fk_qt_doctor", "fk_qt_profile", "fk_qt_reason", "fk_qt_triaged_by", "fk_qt_checked_in_by"]) await q(`ALTER TABLE queue_tickets DROP FOREIGN KEY ${fk}`);
    await q("RENAME TABLE queue_tickets TO visits");
    await q("ALTER TABLE visits RENAME COLUMN ticket_date TO visit_date, RENAME COLUMN booking_id TO appointment_id, RENAME COLUMN patient_profile_id TO patient_id");
    for (const [from, to] of IDX) await q(`ALTER TABLE visits RENAME INDEX ${from} TO ${to}`);
    for (const sql of ADD_FKS_UP) await q(sql);
    await q("ALTER TABLE visits ADD CONSTRAINT chk_visits_priority_reason CHECK ((priority = 'NORMAL' AND priority_reason_code IS NULL) OR (priority <> 'NORMAL' AND priority_reason_code IS NOT NULL))");
    await q("ALTER TABLE visits ADD CONSTRAINT chk_visits_source_appointment CHECK ((source = 'WALK_IN' AND appointment_id IS NULL) OR (source = 'APPOINTMENT' AND appointment_id IS NOT NULL))");

    // Bảng con: cột trỏ tới lượt khám
    await q("ALTER TABLE queue_events DROP FOREIGN KEY fk_qe_ticket");
    await q("ALTER TABLE queue_events RENAME COLUMN ticket_id TO visit_id");
    await q("ALTER TABLE queue_events RENAME INDEX idx_qe_ticket TO idx_qe_visit");
    await q("ALTER TABLE queue_events ADD CONSTRAINT fk_qe_visit FOREIGN KEY (visit_id) REFERENCES visits (id) ON DELETE CASCADE");
    await q("ALTER TABLE ai_predictions DROP FOREIGN KEY fk_ap_ticket");
    await q("ALTER TABLE ai_predictions RENAME COLUMN ticket_id TO visit_id");
    await q("ALTER TABLE ai_predictions RENAME INDEX idx_ap_ticket TO idx_ap_visit");
    await q("ALTER TABLE ai_predictions ADD CONSTRAINT fk_ap_visit FOREIGN KEY (visit_id) REFERENCES visits (id) ON DELETE CASCADE");
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE ai_predictions DROP FOREIGN KEY fk_ap_visit");
    await q("ALTER TABLE ai_predictions RENAME INDEX idx_ap_visit TO idx_ap_ticket");
    await q("ALTER TABLE ai_predictions RENAME COLUMN visit_id TO ticket_id");
    await q("ALTER TABLE queue_events DROP FOREIGN KEY fk_qe_visit");
    await q("ALTER TABLE queue_events RENAME INDEX idx_qe_visit TO idx_qe_ticket");
    await q("ALTER TABLE queue_events RENAME COLUMN visit_id TO ticket_id");

    await q("ALTER TABLE visits DROP CONSTRAINT chk_visits_source_appointment");
    await q("ALTER TABLE visits DROP CONSTRAINT chk_visits_priority_reason");
    for (const fk of FKS_DOWN) await q(`ALTER TABLE visits DROP FOREIGN KEY ${fk}`);
    for (const [from, to] of IDX) await q(`ALTER TABLE visits RENAME INDEX ${to} TO ${from}`);
    await q("ALTER TABLE visits RENAME COLUMN visit_date TO ticket_date, RENAME COLUMN appointment_id TO booking_id, RENAME COLUMN patient_id TO patient_profile_id");
    await q("RENAME TABLE visits TO queue_tickets");
    // dựng lại khoá ngoại của bảng con trỏ về queue_tickets (đã gỡ ở đầu down)
    await q("ALTER TABLE queue_events ADD CONSTRAINT fk_qe_ticket FOREIGN KEY (ticket_id) REFERENCES queue_tickets (id) ON DELETE CASCADE");
    await q("ALTER TABLE ai_predictions ADD CONSTRAINT fk_ap_ticket FOREIGN KEY (ticket_id) REFERENCES queue_tickets (id) ON DELETE CASCADE");

    await q("ALTER TABLE queue_tickets ADD COLUMN walk_in_name VARCHAR(200) NULL AFTER sort_at, ADD COLUMN walk_in_phone VARCHAR(32) NULL AFTER walk_in_name");
    await q("UPDATE queue_tickets t JOIN patients p ON p.id = t.patient_profile_id SET t.walk_in_name = p.full_name, t.walk_in_phone = p.phone_number WHERE t.booking_id IS NULL");

    await q("ALTER TABLE queue_tickets MODIFY priority ENUM('NORMAL','ELDERLY','PRIORITY','EMERGENCY') NOT NULL DEFAULT 'NORMAL'");
    await q("UPDATE queue_tickets SET priority = 'ELDERLY' WHERE priority = 'PRIORITY'");
    await q("ALTER TABLE queue_tickets MODIFY priority ENUM('NORMAL','ELDERLY','EMERGENCY') NOT NULL DEFAULT 'NORMAL'");
    await q("ALTER TABLE queue_tickets MODIFY source ENUM('BOOKED','APPOINTMENT','WALK_IN') NOT NULL DEFAULT 'BOOKED'");
    await q("UPDATE queue_tickets SET source = 'BOOKED' WHERE source = 'APPOINTMENT'");
    await q("ALTER TABLE queue_tickets MODIFY source ENUM('BOOKED','WALK_IN') NOT NULL DEFAULT 'BOOKED'");
    await q("ALTER TABLE queue_tickets MODIFY status ENUM('BOOKED','CHECKED_IN','WAITING','CALLED','IN_PROGRESS','DONE','COMPLETED','NO_SHOW','CANCELLED','POSTPONED') NOT NULL DEFAULT 'BOOKED'");
    await q("UPDATE queue_tickets SET status = 'DONE' WHERE status = 'COMPLETED'");
    await q("ALTER TABLE queue_tickets MODIFY status ENUM('BOOKED','CHECKED_IN','WAITING','CALLED','IN_PROGRESS','DONE','NO_SHOW','CANCELLED','POSTPONED') NOT NULL DEFAULT 'BOOKED'");

    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_booking FOREIGN KEY (booking_id) REFERENCES appointments (id) ON DELETE RESTRICT");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_room FOREIGN KEY (room_id) REFERENCES rooms (id) ON DELETE RESTRICT");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_doctor FOREIGN KEY (doctor_id) REFERENCES users (id) ON DELETE RESTRICT");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_profile FOREIGN KEY (patient_profile_id) REFERENCES patients (id) ON DELETE RESTRICT");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_reason FOREIGN KEY (priority_reason_code) REFERENCES priority_reasons (code) ON DELETE RESTRICT");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_triaged_by FOREIGN KEY (triaged_by) REFERENCES users (id) ON DELETE SET NULL");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_checked_in_by FOREIGN KEY (checked_in_by) REFERENCES users (id) ON DELETE SET NULL");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT chk_qt_priority_reason CHECK ((priority = 'NORMAL' AND priority_reason_code IS NULL) OR (priority <> 'NORMAL' AND priority_reason_code IS NOT NULL))");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT chk_queue_identity CHECK (booking_id IS NOT NULL OR walk_in_name IS NOT NULL)");
  },
};
