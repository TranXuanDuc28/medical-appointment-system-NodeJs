"use strict";
/**
 * V3 PHA 2 — KHUNG GIỜ CÓ CẤU TRÚC VÀ SLOT KHÔNG CÓ CỘT ĐẾM.
 *   time_slots        : khung giờ T1..T8 với giờ bắt đầu/kết thúc kiểu TIME + ca (CHECK start < end); thay JSON `meta` trong reference_codes
 *   appointment_slots : (schedules đổi tên) bỏ `current_patients` và trạng thái 'booked' (cả hai suy ra từ số lịch hẹn đang giữ chỗ);
 *                       `max_patients` -> `capacity`, 'closed' -> `is_closed`; khung giờ tham chiếu time_slots
 * Số chỗ đã đặt = số lịch hẹn đang giữ chỗ trong slot, tính khi cần và kiểm trong giao dịch có khoá dòng slot (bookingService).
 * `down` dựng lại hai cột bằng cách đếm lại từ appointments.
 * Cố ý KHÔNG thêm `appointments.slot_id`: khoá ngoại ghép (doctor_id, work_date, time_code) đã bảo đảm toàn vẹn tham chiếu, khoá thay thế không thêm giá trị.
 * Cố ý dùng chính MÃ (T1..T8) làm khoá của time_slots thay cho id thay thế: mã ổn định, đã là khoá ngoại và là từ vựng của API ở mọi nơi.
 */
const parse = (m) => { if (typeof m === "string") { try { return JSON.parse(m); } catch (e) { return null; } } return m || null; };
const hhmm = (t) => (/^\d{1,2}:\d{2}$/.test(String(t || "")) ? `${String(t).padStart(5, "0")}:00` : null);

module.exports = {
  up: async (queryInterface) => {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, replacements ? { replacements } : undefined);

    await q(`CREATE TABLE time_slots (
      code VARCHAR(32) NOT NULL,
      start_time TIME NOT NULL,
      end_time TIME NOT NULL,
      shift ENUM('MORNING','AFTERNOON') NOT NULL,
      sort_order INT UNSIGNED NOT NULL DEFAULT 0,
      PRIMARY KEY (code),
      CONSTRAINT chk_time_slots_range CHECK (start_time < end_time)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    const [rows] = await q("SELECT code, meta, sort_order FROM reference_codes WHERE type = 'TIME' ORDER BY sort_order, code");
    for (const r of rows) {
      const m = parse(r.meta) || {};
      const start = hhmm(m.start), end = hhmm(m.end);
      if (!start || !end) throw new Error(`Khung giờ ${r.code} thiếu giờ bắt đầu/kết thúc trong meta`);
      const shift = m.shift || (Number(start.slice(0, 2)) < 12 ? "MORNING" : "AFTERNOON");
      await q("INSERT INTO time_slots (code, start_time, end_time, shift, sort_order) VALUES (?,?,?,?,?)", [r.code, start, end, shift, r.sort_order || 0]);
    }
    // Slot đang dùng mã khung giờ không có trong danh mục (không nên xảy ra vì đã có khoá ngoại) -> dừng thay vì mất dữ liệu
    const [[bad]] = await q("SELECT COUNT(*) n FROM schedules WHERE time_code NOT IN (SELECT code FROM time_slots)");
    if (Number(bad.n) > 0) throw new Error(`${bad.n} slot dùng mã khung giờ không có trong time_slots`);

    await q("RENAME TABLE schedules TO appointment_slots");
    await q("ALTER TABLE appointment_slots DROP CHECK chk_schedules_capacity");
    await q("ALTER TABLE appointment_slots ADD COLUMN is_closed TINYINT(1) NOT NULL DEFAULT 0 AFTER room_id");
    await q("UPDATE appointment_slots SET is_closed = IF(status = 'closed', 1, 0)");
    await q("ALTER TABLE appointment_slots DROP COLUMN current_patients, DROP COLUMN status, CHANGE COLUMN max_patients capacity SMALLINT UNSIGNED NOT NULL DEFAULT 1");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT chk_slots_capacity CHECK (capacity >= 1)");
    // khung giờ tham chiếu time_slots (thay reference_codes) và đổi tên chỉ mục/khoá ngoại theo bảng mới
    await q("ALTER TABLE appointment_slots DROP FOREIGN KEY fk_schedules_time");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT fk_slots_time FOREIGN KEY (time_code) REFERENCES time_slots (code) ON UPDATE CASCADE");
    await q("ALTER TABLE appointment_slots RENAME INDEX uq_schedules_slot TO uq_slots_slot, RENAME INDEX idx_schedules_date TO idx_slots_date");
    await q("ALTER TABLE appointment_slots DROP FOREIGN KEY fk_schedules_doctor");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT fk_slots_doctor FOREIGN KEY (doctor_id) REFERENCES users (id) ON DELETE RESTRICT");
    await q("ALTER TABLE appointment_slots DROP FOREIGN KEY fk_schedules_room");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT fk_slots_room FOREIGN KEY (room_id) REFERENCES rooms (id) ON DELETE SET NULL");
    console.log(`[migration] time_slots: ${rows.length} khung giờ; appointment_slots: ${(await q("SELECT COUNT(*) n FROM appointment_slots"))[0][0].n} slot (đã bỏ cột đếm)`);
  },

  down: async (queryInterface) => {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, replacements ? { replacements } : undefined);
    await q("ALTER TABLE appointment_slots DROP FOREIGN KEY fk_slots_room");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT fk_schedules_room FOREIGN KEY (room_id) REFERENCES rooms (id) ON DELETE SET NULL");
    await q("ALTER TABLE appointment_slots DROP FOREIGN KEY fk_slots_doctor");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT fk_schedules_doctor FOREIGN KEY (doctor_id) REFERENCES users (id) ON DELETE RESTRICT");
    await q("ALTER TABLE appointment_slots RENAME INDEX uq_slots_slot TO uq_schedules_slot, RENAME INDEX idx_slots_date TO idx_schedules_date");
    await q("ALTER TABLE appointment_slots DROP FOREIGN KEY fk_slots_time");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT fk_schedules_time FOREIGN KEY (time_code) REFERENCES reference_codes (code) ON UPDATE CASCADE");
    await q("ALTER TABLE appointment_slots DROP CHECK chk_slots_capacity");
    await q("ALTER TABLE appointment_slots CHANGE COLUMN capacity max_patients SMALLINT UNSIGNED NOT NULL DEFAULT 1, ADD COLUMN current_patients SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER max_patients, ADD COLUMN status ENUM('available','booked','closed') NOT NULL DEFAULT 'available' AFTER current_patients");
    // đếm lại từ lịch hẹn đang giữ chỗ (HELD còn hạn, CONFIRMED, FULFILLED); không vượt sức chứa
    await q(`UPDATE appointment_slots s SET s.current_patients = LEAST(s.max_patients, (
               SELECT COUNT(*) FROM appointments a WHERE a.doctor_id = s.doctor_id AND a.work_date = s.work_date AND a.time_code = s.time_code
                  AND (a.status IN ('CONFIRMED','FULFILLED') OR (a.status = 'HELD' AND a.hold_expires_at > NOW()))))`);
    await q("UPDATE appointment_slots SET status = IF(is_closed = 1, 'closed', IF(current_patients >= max_patients, 'booked', 'available'))");
    await q("ALTER TABLE appointment_slots DROP COLUMN is_closed");
    await q("ALTER TABLE appointment_slots ADD CONSTRAINT chk_schedules_capacity CHECK (max_patients >= 1 AND current_patients <= max_patients)");
    await q("RENAME TABLE appointment_slots TO schedules");
    await q("DROP TABLE time_slots");
  },
};
