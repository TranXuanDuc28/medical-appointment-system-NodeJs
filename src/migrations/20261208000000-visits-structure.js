"use strict";

/**
 * V3 – PHA 4a: cấu trúc của "lượt khám" (visit) trên bảng queue_tickets hiện tại (đổi tên/giá trị ở 4b).
 *  - priority_reasons : danh mục lý do ưu tiên (cao tuổi, trẻ nhỏ, thai phụ, khuyết tật, khác, cấp cứu)
 *  - visit_calls      : LỊCH SỬ gọi số (ai gọi lúc nào) — thay "chỉ có số đếm"; nạp từ queue_events (CALL)
 *  - queue_counters   : bộ đếm số thứ tự theo (phòng, ngày, ca) — cấp số bằng một câu UPDATE thay cho khoá dòng phòng + MAX(seq)
 *  - queue_tickets    : thêm priority_reason_code, triaged_by/at/note (người phân loại cấp cứu), checked_in_by;
 *                       patient_profile_id BẮT BUỘC (mọi lượt khám phải gắn một bệnh nhân), khoá ngoại RESTRICT
 *  - CHECK            : ưu tiên khác NORMAL thì bắt buộc có lý do; NORMAL thì không có lý do
 * call_count/called_at vẫn giữ làm "chuỗi gọi hiện tại" (đặt lại khi vắng mặt/chuyển phòng) — visit_calls là nhật ký đầy đủ.
 * Hoàn tác được (down).
 */
const TBL = {
  priority_reasons: `CREATE TABLE priority_reasons (
  code VARCHAR(32) NOT NULL,
  name_vi VARCHAR(120) NOT NULL,
  name_en VARCHAR(120) NOT NULL,
  kind ENUM('PRIORITY','EMERGENCY') NOT NULL,
  auto_by_age TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Hệ thống tự gán theo ngày sinh',
  sort_order SMALLINT NOT NULL DEFAULT 0,
  PRIMARY KEY (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  visit_calls: `CREATE TABLE visit_calls (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  visit_id BIGINT UNSIGNED NOT NULL,
  called_at DATETIME(3) NOT NULL,
  called_by BIGINT UNSIGNED NULL,
  channel ENUM('DOCTOR','SYSTEM') NOT NULL DEFAULT 'DOCTOR',
  PRIMARY KEY (id),
  KEY idx_vc_visit (visit_id, called_at),
  CONSTRAINT fk_vc_visit FOREIGN KEY (visit_id) REFERENCES queue_tickets (id) ON DELETE CASCADE,
  CONSTRAINT fk_vc_user FOREIGN KEY (called_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  queue_counters: `CREATE TABLE queue_counters (
  room_id BIGINT UNSIGNED NOT NULL,
  visit_date DATE NOT NULL,
  shift ENUM('MORNING','AFTERNOON') NOT NULL,
  last_seq INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, visit_date, shift),
  CONSTRAINT fk_qc_room FOREIGN KEY (room_id) REFERENCES rooms (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
};

const REASONS = [
  ["ELDERLY", "Người cao tuổi (từ 65 tuổi)", "Elderly (65 and over)", "PRIORITY", 1, 1],
  ["CHILD", "Trẻ nhỏ (từ 6 tuổi trở xuống)", "Young child (6 and under)", "PRIORITY", 1, 2],
  ["PREGNANT", "Phụ nữ có thai", "Pregnant woman", "PRIORITY", 0, 3],
  ["DISABLED", "Người khuyết tật", "Person with disability", "PRIORITY", 0, 4],
  ["OTHER_PRIORITY", "Lý do ưu tiên khác", "Other priority reason", "PRIORITY", 0, 5],
  ["CRITICAL", "Cấp cứu / nguy kịch", "Critical / emergency", "EMERGENCY", 0, 6],
];

module.exports = {
  up: async (queryInterface) => {
    const q = (sql, opts) => queryInterface.sequelize.query(sql, opts);
    await q(TBL.priority_reasons);
    for (const [code, vi, en, kind, auto, sort] of REASONS) {
      await q("INSERT INTO priority_reasons (code, name_vi, name_en, kind, auto_by_age, sort_order) VALUES (?,?,?,?,?,?)", { replacements: [code, vi, en, kind, auto, sort] });
    }
    await q(TBL.visit_calls);
    await q(TBL.queue_counters);

    // Nạp lịch sử gọi số từ nhật ký sự kiện (giữ nguyên thời điểm và người gọi) và bộ đếm từ số thứ tự lớn nhất hiện có
    await q(`INSERT INTO visit_calls (visit_id, called_at, called_by, channel)
             SELECT e.ticket_id, e.created_at, e.actor_user_id, IF(e.actor_user_id IS NULL, 'SYSTEM', 'DOCTOR') FROM queue_events e WHERE e.event_type = 'CALL' ORDER BY e.id`);
    await q(`INSERT INTO queue_counters (room_id, visit_date, shift, last_seq)
             SELECT room_id, ticket_date, shift, MAX(seq) FROM queue_tickets GROUP BY room_id, ticket_date, shift`);

    // Mọi lượt khám phải có bệnh nhân: lịch hẹn của tài khoản chưa có hồ sơ SELF -> tạo hồ sơ từ chính tài khoản đó
    const [needy] = await q(`SELECT DISTINCT u.id, TRIM(CONCAT(COALESCE(u.first_name,''), ' ', COALESCE(u.last_name,''))) AS name, u.phone_number AS phone, u.address AS address
        FROM appointments a JOIN users u ON u.id = a.booked_by_user_id
       WHERE a.patient_id IS NULL AND NOT EXISTS (SELECT 1 FROM account_patients ap WHERE ap.user_id = u.id AND ap.relationship = 'SELF')`);
    for (const u of needy) {
      const [patientId] = await q("INSERT INTO patients (full_name, phone_number, address) VALUES (?,?,?)", { replacements: [u.name || `Tài khoản ${u.id}`, u.phone, u.address] });
      await q("INSERT INTO account_patients (user_id, patient_id, relationship) VALUES (?,?,'SELF')", { replacements: [u.id, patientId] });
    }
    await q(`UPDATE appointments a JOIN account_patients ap ON ap.user_id = a.booked_by_user_id AND ap.relationship = 'SELF' SET a.patient_id = ap.patient_id WHERE a.patient_id IS NULL`);
    await q(`UPDATE queue_tickets t JOIN appointments a ON a.id = t.booking_id SET t.patient_profile_id = a.patient_id WHERE t.patient_profile_id IS NULL`);
    const [[{ nulls }]] = await q("SELECT COUNT(*) AS nulls FROM queue_tickets WHERE patient_profile_id IS NULL");
    if (Number(nulls) > 0) throw new Error(`Còn ${nulls} lượt khám chưa gắn được bệnh nhân — dừng di chuyển`);

    await q(`ALTER TABLE queue_tickets
      ADD COLUMN priority_reason_code VARCHAR(32) NULL AFTER priority,
      ADD COLUMN triaged_by BIGINT UNSIGNED NULL AFTER priority_reason_code,
      ADD COLUMN triaged_at DATETIME(3) NULL AFTER triaged_by,
      ADD COLUMN triage_note VARCHAR(500) NULL AFTER triaged_at,
      ADD COLUMN checked_in_by BIGINT UNSIGNED NULL AFTER check_in_at`);

    // Lý do ưu tiên cho dữ liệu cũ
    await q(`UPDATE queue_tickets t LEFT JOIN patients p ON p.id = t.patient_profile_id
                SET t.priority_reason_code = CASE
                  WHEN p.date_of_birth IS NOT NULL AND TIMESTAMPDIFF(YEAR, p.date_of_birth, t.ticket_date) >= 65 THEN 'ELDERLY'
                  WHEN p.date_of_birth IS NOT NULL AND TIMESTAMPDIFF(YEAR, p.date_of_birth, t.ticket_date) <= 6 THEN 'CHILD'
                  ELSE 'OTHER_PRIORITY' END
              WHERE t.priority = 'ELDERLY'`);
    await q("UPDATE queue_tickets SET priority_reason_code = 'CRITICAL' WHERE priority = 'EMERGENCY'");
    await q(`UPDATE queue_tickets t JOIN (SELECT ticket_id, MAX(id) AS last_id FROM queue_events WHERE event_type = 'EMERGENCY' GROUP BY ticket_id) m ON m.ticket_id = t.id
               JOIN queue_events e ON e.id = m.last_id
                SET t.triaged_by = e.actor_user_id, t.triaged_at = e.created_at, t.triage_note = LEFT(JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.reason')), 500)
              WHERE t.priority = 'EMERGENCY'`);
    await q(`UPDATE queue_tickets t JOIN (SELECT ticket_id, MIN(id) AS first_id FROM queue_events WHERE event_type IN ('CHECK_IN','WALK_IN') GROUP BY ticket_id) m ON m.ticket_id = t.id
               JOIN queue_events e ON e.id = m.first_id SET t.checked_in_by = e.actor_user_id`);

    await q("ALTER TABLE queue_tickets DROP FOREIGN KEY fk_qt_profile"); // MySQL không cho NOT NULL khi khoá ngoại còn ON DELETE SET NULL
    await q("ALTER TABLE queue_tickets MODIFY patient_profile_id BIGINT UNSIGNED NOT NULL");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_profile FOREIGN KEY (patient_profile_id) REFERENCES patients (id) ON DELETE RESTRICT");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_reason FOREIGN KEY (priority_reason_code) REFERENCES priority_reasons (code) ON DELETE RESTRICT"); // không ON UPDATE CASCADE: MySQL không cho CHECK dùng cột có hành động tham chiếu; mã lý do là bất biến
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_triaged_by FOREIGN KEY (triaged_by) REFERENCES users (id) ON DELETE SET NULL");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_checked_in_by FOREIGN KEY (checked_in_by) REFERENCES users (id) ON DELETE SET NULL");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT chk_qt_priority_reason CHECK ((priority = 'NORMAL' AND priority_reason_code IS NULL) OR (priority <> 'NORMAL' AND priority_reason_code IS NOT NULL))");
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("ALTER TABLE queue_tickets DROP CONSTRAINT chk_qt_priority_reason");
    await q("ALTER TABLE queue_tickets DROP FOREIGN KEY fk_qt_checked_in_by");
    await q("ALTER TABLE queue_tickets DROP FOREIGN KEY fk_qt_triaged_by");
    await q("ALTER TABLE queue_tickets DROP FOREIGN KEY fk_qt_reason");
    await q("ALTER TABLE queue_tickets DROP FOREIGN KEY fk_qt_profile");
    await q("ALTER TABLE queue_tickets MODIFY patient_profile_id BIGINT UNSIGNED NULL");
    await q("ALTER TABLE queue_tickets ADD CONSTRAINT fk_qt_profile FOREIGN KEY (patient_profile_id) REFERENCES patients (id) ON DELETE SET NULL");
    await q("ALTER TABLE queue_tickets DROP COLUMN priority_reason_code, DROP COLUMN triaged_by, DROP COLUMN triaged_at, DROP COLUMN triage_note, DROP COLUMN checked_in_by");
    await q("DROP TABLE queue_counters");
    await q("DROP TABLE visit_calls");
    await q("DROP TABLE priority_reasons");
  },
};
