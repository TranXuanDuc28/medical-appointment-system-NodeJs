"use strict";
/**
 * V3 PHA 5b — BỆNH ÁN CÓ CẤU TRÚC (thay medical_records).
 *   encounters         : mỗi lượt khám tối đa một bệnh án (visit_id UNIQUE NOT NULL): chẩn đoán, khám lâm sàng, kết luận, lời dặn, dị ứng, PDF đơn thuốc
 *   prescription_items : các dòng đơn thuốc (tên, số lượng, đơn giá, liều dùng, cách dùng; medicine_id tham chiếu danh mục nếu có)
 * Bảng cũ medical_records đổi tên legacy_medical_records (lưu trữ, bỏ ở pha 6). Bệnh án cũ gắn lịch hẹn → gắn lượt khám của lịch hẹn đó
 * (chưa có lượt khám thì tạo lượt khám lịch sử COMPLETED). Bệnh án không gắn lịch hẹn nào (lịch hẹn đã bị xoá) không có lượt khám để gắn:
 * ở lại legacy_medical_records và lịch sử khám vẫn đọc được từ đó.
 * `down` dựng lại medical_records từ encounters (kể cả bệnh án mới) + phần mồ côi trong legacy_medical_records.
 */
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const parseJson = (s) => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
const MORNING = new Set(["T1", "T2", "T3", "T4"]);
const text = (v) => (v === undefined || v === null || v === "" ? null : String(v));

const SQL = {
  encounters: `CREATE TABLE encounters (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  visit_id BIGINT UNSIGNED NOT NULL,
  doctor_id BIGINT UNSIGNED NOT NULL,
  diagnosis TEXT NULL,
  clinical_exam TEXT NULL,
  detail_exam TEXT NULL,
  conclusion TEXT NULL,
  advice TEXT NULL,
  allergy TEXT NULL,
  document LONGBLOB NULL COMMENT 'PDF đơn thuốc/hoá đơn (base64)',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_encounters_visit (visit_id),
  KEY idx_encounters_doctor (doctor_id, created_at),
  CONSTRAINT fk_encounters_visit FOREIGN KEY (visit_id) REFERENCES visits (id) ON DELETE RESTRICT,
  CONSTRAINT fk_encounters_doctor FOREIGN KEY (doctor_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  prescription_items: `CREATE TABLE prescription_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  encounter_id BIGINT UNSIGNED NOT NULL,
  medicine_id BIGINT UNSIGNED NULL,
  name VARCHAR(255) NOT NULL,
  quantity INT UNSIGNED NOT NULL DEFAULT 1,
  unit_price DECIMAL(12,0) NOT NULL DEFAULT 0,
  dosage VARCHAR(255) NULL,
  instruction VARCHAR(500) NULL,
  sort_order INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_pi_encounter (encounter_id, sort_order),
  CONSTRAINT chk_pi_quantity CHECK (quantity >= 1),
  CONSTRAINT chk_pi_price CHECK (unit_price >= 0),
  CONSTRAINT fk_pi_encounter FOREIGN KEY (encounter_id) REFERENCES encounters (id) ON DELETE CASCADE,
  CONSTRAINT fk_pi_medicine FOREIGN KEY (medicine_id) REFERENCES medicines (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
};

module.exports = {
  up: async (queryInterface) => {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, replacements ? { replacements } : undefined);
    await q("RENAME TABLE medical_records TO legacy_medical_records");
    await q(SQL.encounters);
    await q(SQL.prescription_items);

    const firstRoom = (await q("SELECT id, code FROM rooms WHERE is_active = 1 ORDER BY id LIMIT 1"))[0][0];
    // Lượt khám lịch sử cho lịch hẹn cũ chưa từng có lượt khám (cùng cách dựng với pha 5a)
    const syntheticVisit = async (appointmentId) => {
      const [[a]] = await q("SELECT * FROM appointments WHERE id = ?", [appointmentId]);
      let patientId = a.patient_id;
      if (!patientId) {
        const [[link]] = await q("SELECT patient_id FROM account_patients WHERE user_id = ? AND relationship = 'SELF' LIMIT 1", [a.booked_by_user_id]);
        if (link) patientId = link.patient_id;
        else {
          const [[u]] = await q("SELECT first_name, last_name, phone_number, address FROM users WHERE id = ?", [a.booked_by_user_id]);
          const [pid] = await q("INSERT INTO patients (full_name, phone_number, address) VALUES (?,?,?)", [`${(u && u.first_name) || ""} ${(u && u.last_name) || ""}`.trim() || `Tài khoản ${a.booked_by_user_id}`, u && u.phone_number, u && u.address]);
          await q("INSERT INTO account_patients (user_id, patient_id, relationship) VALUES (?,?,'SELF')", [a.booked_by_user_id, pid]);
          patientId = pid;
        }
        await q("UPDATE appointments SET patient_id = ? WHERE id = ?", [patientId, appointmentId]);
      }
      const [[sch]] = await q("SELECT room_id FROM schedules WHERE doctor_id = ? AND work_date = ? AND time_code = ?", [a.doctor_id, a.work_date, a.time_code]);
      let room = firstRoom;
      if (sch && sch.room_id) room = (await q("SELECT id, code FROM rooms WHERE id = ?", [sch.room_id]))[0][0] || firstRoom;
      if (!room) throw new Error("Không có phòng nào để gắn lượt khám lịch sử");
      const shift = MORNING.has(a.time_code) ? "MORNING" : "AFTERNOON";
      await q("INSERT INTO queue_counters (room_id, visit_date, shift, last_seq) VALUES (?,?,?,1) ON DUPLICATE KEY UPDATE last_seq = last_seq + 1", [room.id, a.work_date, shift]);
      const [[c]] = await q("SELECT last_seq FROM queue_counters WHERE room_id = ? AND visit_date = ? AND shift = ?", [room.id, a.work_date, shift]);
      const when = a.confirmed_at || a.created_at;
      const [vid] = await q(`INSERT INTO visits (appointment_id, room_id, doctor_id, patient_id, visit_date, shift, seq, display_no, source, priority, status, check_in_at, sort_at, call_count, postponed_count)
                             VALUES (?,?,?,?,?,?,?,?,'APPOINTMENT','NORMAL','COMPLETED',?,?,0,0)`,
        [appointmentId, room.id, a.doctor_id, patientId, a.work_date, shift, c.last_seq, `${String(room.code).replace(/\s+/g, "").slice(0, 10)}-${String(c.last_seq).padStart(3, "0")}`, when, when]);
      return vid;
    };

    const [records] = await q("SELECT * FROM legacy_medical_records ORDER BY id");
    let made = 0, orphans = 0, synthetic = 0, lines = 0;
    for (const r of records) {
      if (!r.booking_id) { orphans++; continue; }
      let [[v]] = await q("SELECT id FROM visits WHERE appointment_id = ?", [r.booking_id]);
      let visitId = v && v.id;
      if (!visitId) { visitId = await syntheticVisit(r.booking_id); synthetic++; }
      const d = parseJson(r.description) || {};
      const [encId] = await q(
        `INSERT INTO encounters (visit_id, doctor_id, diagnosis, clinical_exam, detail_exam, conclusion, advice, allergy, document, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [visitId, r.doctor_id, text(d.diagnosis), text(d.clinicalExam), text(d.detailExam), text(d.treatment), text(d.advice), text(d.allergy), r.document, r.created_at, r.updated_at]);
      const items = Array.isArray(d.prescription) ? d.prescription.filter((m) => m && (m.name || m.label)) : [];
      let order = 0;
      for (const m of items) {
        const medId = Number(m.value);
        let medicineId = null;
        if (Number.isSafeInteger(medId) && medId > 0) {
          const [[med]] = await q("SELECT id FROM medicines WHERE id = ?", [medId]);
          if (med) medicineId = med.id;
        }
        await q("INSERT INTO prescription_items (encounter_id, medicine_id, name, quantity, unit_price, dosage, instruction, sort_order) VALUES (?,?,?,?,?,?,?,?)",
          [encId, medicineId, String(m.name || m.label).slice(0, 255), Math.max(1, Math.floor(num(m.quantity) || 1)), Math.max(0, Math.round(num(m.price))), text(m.dosage) && String(m.dosage).slice(0, 255), text(m.note) && String(m.note).slice(0, 500), order++]);
        lines++;
      }
      made++;
    }
    console.log(`[migration] bệnh án đã đổ: ${made} (${lines} dòng thuốc; tạo ${synthetic} lượt khám lịch sử; ${orphans} bệnh án không gắn lịch hẹn giữ ở legacy_medical_records)`);
  },

  down: async (queryInterface) => {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, replacements ? { replacements } : undefined);
    // Dựng lại medical_records: bệnh án mồ côi từ bản lưu + toàn bộ encounters (mô tả JSON dựng lại từ cột và dòng thuốc)
    await q(`CREATE TABLE medical_records_restore (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, booking_id BIGINT UNSIGNED NULL, patient_id BIGINT UNSIGNED NOT NULL, patient_profile_id BIGINT UNSIGNED NULL,
      doctor_id BIGINT UNSIGNED NOT NULL, description MEDIUMTEXT NULL, document LONGBLOB NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await q(`INSERT INTO medical_records_restore (booking_id, patient_id, patient_profile_id, doctor_id, description, document, created_at, updated_at)
             SELECT booking_id, patient_id, patient_profile_id, doctor_id, description, document, created_at, updated_at FROM legacy_medical_records WHERE booking_id IS NULL`);
    const [encs] = await q(`SELECT e.*, v.appointment_id, v.patient_id AS visit_patient, a.booked_by_user_id FROM encounters e JOIN visits v ON v.id = e.visit_id LEFT JOIN appointments a ON a.id = v.appointment_id ORDER BY e.id`);
    for (const e of encs) {
      const [items] = await q("SELECT * FROM prescription_items WHERE encounter_id = ? ORDER BY sort_order, id", [e.id]);
      const prescription = items.map((i) => ({ value: i.medicine_id, label: i.name, name: i.name, price: num(i.unit_price), quantity: i.quantity, dosage: i.dosage, note: i.instruction, total: num(i.unit_price) * i.quantity }));
      const description = JSON.stringify({ diagnosis: e.diagnosis, clinicalExam: e.clinical_exam, detailExam: e.detail_exam, treatment: e.conclusion, advice: e.advice, allergy: e.allergy, prescription });
      // medical_records.patient_id là TÀI KHOẢN đặt lịch; lượt khám vãng lai không có tài khoản thì dùng bác sĩ không được -> bỏ qua bệnh án vãng lai (không có chỗ lưu ở mô hình cũ)
      if (!e.booked_by_user_id) continue;
      await q("INSERT INTO medical_records_restore (booking_id, patient_id, patient_profile_id, doctor_id, description, document, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
        [e.appointment_id, e.booked_by_user_id, e.visit_patient, e.doctor_id, description, e.document, e.created_at, e.updated_at]);
    }
    await q("DROP TABLE prescription_items");
    await q("DROP TABLE encounters");
    await q("DROP TABLE legacy_medical_records");
    await q("RENAME TABLE medical_records_restore TO medical_records");
    await q("ALTER TABLE medical_records ADD UNIQUE KEY uq_medical_records_booking (booking_id), ADD KEY idx_mr_patient (patient_id, created_at), ADD KEY idx_mr_doctor (doctor_id, created_at), ADD KEY fk_mr_profile (patient_profile_id)");
    await q("ALTER TABLE medical_records ADD CONSTRAINT fk_mr_booking FOREIGN KEY (booking_id) REFERENCES appointments (id) ON DELETE SET NULL, ADD CONSTRAINT fk_mr_doctor FOREIGN KEY (doctor_id) REFERENCES users (id) ON DELETE RESTRICT, ADD CONSTRAINT fk_mr_patient FOREIGN KEY (patient_id) REFERENCES users (id) ON DELETE RESTRICT, ADD CONSTRAINT fk_mr_profile FOREIGN KEY (patient_profile_id) REFERENCES patients (id) ON DELETE SET NULL");
  },
};
