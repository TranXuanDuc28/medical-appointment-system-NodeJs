"use strict";

/**
 * V3 – PHA 5a: HOÁ ĐƠN gắn với LƯỢT KHÁM (thay cho "payments" gắn lịch hẹn hoặc vé).
 *   invoices      : mỗi lượt khám tối đa một hoá đơn (visit_id UNIQUE NOT NULL), trạng thái UNPAID | PAID | VOID, tổng tiền
 *   invoice_items : dòng hoá đơn thật (EXAM / MEDICINE / TEST / OTHER, số lượng × đơn giá, thành tiền là cột sinh) — thay cho JSON ở payments.description
 *   payments      : GIAO DỊCH thanh toán của hoá đơn (phương thức, số tiền, thời điểm, thu ngân, mã giao dịch cổng UNIQUE)
 *   appointments  : bỏ cột tạm billing_stage (trạng thái thu tiền nay nằm ở hoá đơn)
 * Bảng payments cũ đổi tên thành legacy_payments (LƯU TRỮ, bỏ ở pha 6) sau khi đổ dữ liệu sang bảng mới.
 *
 * Đổ dữ liệu: mỗi dòng payments cũ -> một hoá đơn (gắn lượt khám sẵn có của vé vãng lai / của lịch hẹn; nếu lịch hẹn cũ chưa từng có lượt khám
 * thì TẠO lượt khám lịch sử COMPLETED để hoá đơn có chủ). Dòng hoá đơn lấy từ đơn thuốc trong bệnh án nếu có, không thì từ mô tả cũ
 * (tiền khám / tiền thuốc); luôn bảo toàn TỔNG. Đã thanh toán (paid_at) -> một giao dịch.
 * Hoàn tác (down) dựng lại payments cũ từ hoá đơn; hoá đơn tạo SAU migration vẫn được đưa về dạng cũ.
 */
const SQL = {
  invoices: `CREATE TABLE invoices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  visit_id BIGINT UNSIGNED NOT NULL,
  status ENUM('UNPAID','PAID','VOID') NOT NULL DEFAULT 'UNPAID',
  total DECIMAL(12,0) NOT NULL DEFAULT 0,
  issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_invoices_visit (visit_id),
  KEY idx_invoices_status (status, issued_at),
  CONSTRAINT chk_invoices_total CHECK (total >= 0),
  CONSTRAINT fk_invoices_visit FOREIGN KEY (visit_id) REFERENCES visits (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  invoice_items: `CREATE TABLE invoice_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('EXAM','MEDICINE','TEST','OTHER') NOT NULL,
  description VARCHAR(255) NOT NULL,
  quantity INT UNSIGNED NOT NULL DEFAULT 1,
  unit_price DECIMAL(12,0) NOT NULL DEFAULT 0,
  line_total DECIMAL(14,0) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  PRIMARY KEY (id),
  KEY idx_ii_invoice (invoice_id),
  CONSTRAINT chk_ii_qty CHECK (quantity >= 1),
  CONSTRAINT chk_ii_price CHECK (unit_price >= 0),
  CONSTRAINT fk_ii_invoice FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  payments: `CREATE TABLE payments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NOT NULL,
  method VARCHAR(20) NOT NULL DEFAULT 'CASH',
  amount DECIMAL(12,0) NOT NULL,
  paid_at DATETIME NOT NULL,
  cashier_name VARCHAR(255) NULL,
  cashier_id BIGINT UNSIGNED NULL,
  gateway_ref VARCHAR(64) NULL COMMENT 'Mã giao dịch PayOS/Casso – chống xử lý webhook trùng',
  note VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payments_gateway_ref (gateway_ref),
  KEY idx_payments_invoice (invoice_id),
  CONSTRAINT chk_payment_tx_amount CHECK (amount >= 0), -- tên khác bảng legacy_payments (tên CHECK là toàn cục trong MySQL)
  CONSTRAINT fk_payments_invoice FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE RESTRICT,
  CONSTRAINT fk_payments_cashier FOREIGN KEY (cashier_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
};

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const parseJson = (s) => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
const MORNING = new Set(["T1", "T2", "T3", "T4"]);

module.exports = {
  up: async (queryInterface) => {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, replacements ? { replacements } : undefined);
    await q("RENAME TABLE payments TO legacy_payments");
    await q(SQL.invoices);
    await q(SQL.invoice_items);
    await q(SQL.payments);

    const firstRoom = (await q("SELECT id, code FROM rooms WHERE is_active = 1 ORDER BY id LIMIT 1"))[0][0];

    // Lượt khám lịch sử cho lịch hẹn cũ chưa từng có lượt khám (để hoá đơn có chủ)
    const syntheticVisit = async (appointmentId) => {
      const [[a]] = await q("SELECT * FROM appointments WHERE id = ?", [appointmentId]);
      if (!a) throw new Error(`Hoá đơn cũ trỏ tới lịch hẹn ${appointmentId} không tồn tại`);
      let patientId = a.patient_id;
      if (!patientId) { // tài khoản chưa có hồ sơ: dùng/ tạo hồ sơ SELF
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

    const [legacy] = await q("SELECT * FROM legacy_payments ORDER BY id");
    let made = 0, synthetic = 0;
    for (const p of legacy) {
      let visitId = p.queue_ticket_id;
      if (!visitId && p.booking_id) {
        const [[v]] = await q("SELECT id FROM visits WHERE appointment_id = ?", [p.booking_id]);
        if (v) visitId = v.id; else { visitId = await syntheticVisit(p.booking_id); synthetic++; }
      }
      if (!visitId) throw new Error(`Hoá đơn cũ ${p.id} không gắn lịch hẹn lẫn vé`);
      const amount = num(p.amount);
      const breakdown = parseJson(p.description) || {};
      // đơn thuốc trong bệnh án (nếu có) -> các dòng thuốc
      let lines = [];
      if (p.booking_id) {
        const [[rec]] = await q("SELECT description FROM medical_records WHERE booking_id = ?", [p.booking_id]);
        const d = rec && parseJson(rec.description);
        if (d && Array.isArray(d.prescription)) {
          lines = d.prescription.filter((m) => m && (m.name || m.label)).map((m) => ({ desc: String(m.name || m.label).slice(0, 255), qty: Math.max(1, Math.floor(num(m.quantity) || 1)), price: Math.max(0, Math.round(num(m.price))) }));
        }
      }
      let medTotal = lines.reduce((s, l) => s + l.qty * l.price, 0);
      const feeMed = num(breakdown.medicineFee);
      if (lines.length === 0 && feeMed > 0) { lines = [{ desc: "Thuốc (tổng hợp từ hoá đơn cũ)", qty: 1, price: Math.min(feeMed, amount) }]; medTotal = lines[0].price; }
      if (medTotal > amount) { lines = [{ desc: "Thuốc (tổng hợp từ hoá đơn cũ)", qty: 1, price: amount }]; medTotal = amount; }
      const exam = amount - medTotal;

      const paid = !!p.paid_at;
      const [invoiceId] = await q("INSERT INTO invoices (visit_id, status, total, issued_at, created_at) VALUES (?,?,?,?,?)", [visitId, paid ? "PAID" : "UNPAID", amount, p.created_at, p.created_at]);
      await q("INSERT INTO invoice_items (invoice_id, kind, description, quantity, unit_price) VALUES (?,'EXAM','Khám bệnh',1,?)", [invoiceId, exam]);
      for (const l of lines) await q("INSERT INTO invoice_items (invoice_id, kind, description, quantity, unit_price) VALUES (?,'MEDICINE',?,?,?)", [invoiceId, l.desc, l.qty, l.price]);
      if (paid) {
        await q("INSERT INTO payments (invoice_id, method, amount, paid_at, cashier_name, gateway_ref, note, created_at) VALUES (?,?,?,?,?,?,?,?)",
          [invoiceId, p.payment_method || "CASH", amount, p.paid_at, p.cashier || null, p.gateway_ref || null, breakdown.note ? String(breakdown.note).slice(0, 500) : null, p.created_at]);
      }
      made++;
    }
    console.log(`[migration] hoá đơn đã đổ: ${made} (tạo ${synthetic} lượt khám lịch sử)`);

    await q("ALTER TABLE appointments DROP COLUMN billing_stage");
  },

  down: async (queryInterface) => {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, replacements ? { replacements } : undefined);
    await q("ALTER TABLE appointments ADD COLUMN billing_stage ENUM('NONE','EXAMINED','UNPAID','PAID') NOT NULL DEFAULT 'NONE' AFTER status");
    await q(`UPDATE appointments a JOIN visits v ON v.appointment_id = a.id JOIN invoices i ON i.visit_id = v.id
                SET a.billing_stage = IF(i.status = 'PAID', 'PAID', 'UNPAID') WHERE a.status = 'FULFILLED'`);
    await q("UPDATE appointments SET billing_stage = 'EXAMINED' WHERE status = 'FULFILLED' AND billing_stage = 'NONE'");

    // Dựng lại payments cũ từ hoá đơn (kể cả hoá đơn mới tạo sau migration); legacy_payments chỉ là bản lưu
    await q("DROP TABLE legacy_payments");
    await q(`CREATE TABLE payments_restore (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, booking_id BIGINT UNSIGNED NULL, queue_ticket_id BIGINT UNSIGNED NULL, cashier_name VARCHAR(255) NULL,
      amount DECIMAL(12,0) NOT NULL DEFAULT 0, payment_method VARCHAR(20) NOT NULL DEFAULT 'CASH', paid_at DATETIME NULL, gateway_ref VARCHAR(64) NULL,
      description TEXT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id), UNIQUE KEY uq_payments_booking (booking_id), UNIQUE KEY uq_payments_gateway_ref (gateway_ref), UNIQUE KEY uq_payments_ticket (queue_ticket_id),
      CONSTRAINT chk_payments_amount CHECK (amount >= 0), CONSTRAINT chk_payments_subject CHECK (booking_id IS NOT NULL OR queue_ticket_id IS NOT NULL)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    const [invs] = await q("SELECT i.id, i.visit_id, i.status, i.total, i.issued_at, v.appointment_id FROM invoices i JOIN visits v ON v.id = i.visit_id ORDER BY i.id");
    for (const i of invs) {
      const [[pay]] = await q("SELECT * FROM payments WHERE invoice_id = ? ORDER BY id LIMIT 1", [i.id]);
      const [[items]] = await q("SELECT COALESCE(SUM(CASE WHEN kind='MEDICINE' THEN line_total ELSE 0 END),0) med, COALESCE(SUM(CASE WHEN kind<>'MEDICINE' THEN line_total ELSE 0 END),0) exam, SUM(kind='MEDICINE') n FROM invoice_items WHERE invoice_id = ?", [i.id]);
      const breakdown = JSON.stringify({ examinationFee: num(items.exam), medicineFee: num(items.med), totalFee: num(i.total), medicinesCount: num(items.n) });
      await q("INSERT INTO payments_restore (booking_id, queue_ticket_id, cashier_name, amount, payment_method, paid_at, gateway_ref, description, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        [i.appointment_id || null, i.appointment_id ? null : i.visit_id, pay ? pay.cashier_name : "Chờ thanh toán", num(i.total), pay ? pay.method : "CASH", pay ? pay.paid_at : null, pay ? pay.gateway_ref : null, breakdown, i.issued_at]);
    }
    await q("DROP TABLE payments");
    await q("DROP TABLE invoice_items");
    await q("DROP TABLE invoices");
    await q("RENAME TABLE payments_restore TO payments");
    await q("ALTER TABLE payments ADD CONSTRAINT fk_payments_booking FOREIGN KEY (booking_id) REFERENCES appointments (id) ON DELETE RESTRICT");
    await q("ALTER TABLE payments ADD CONSTRAINT fk_payments_ticket FOREIGN KEY (queue_ticket_id) REFERENCES visits (id) ON DELETE RESTRICT");
  },
};
