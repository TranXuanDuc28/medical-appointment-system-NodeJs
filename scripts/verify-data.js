/**
 * ĐỐI CHIẾU DỮ LIỆU TRƯỚC/SAU mỗi pha thiết kế lại v3 — theo chỉ số NGHIỆP VỤ, không theo tên bảng
 * (nên so được mô hình cũ với mô hình mới).
 *
 *   node scripts/verify-data.js --save truoc-pha1.json      -> chụp các chỉ số hiện tại
 *   node scripts/verify-data.js --compare truoc-pha1.json   -> chụp lại rồi so; thoát mã 1 nếu có chỉ số lệch
 *   node scripts/verify-data.js                              -> chỉ in các chỉ số hiện tại
 *
 * Mỗi chỉ số có hai cách tính: `v2` (schema hiện tại) và `v3` (schema đích, bổ sung dần ở từng pha).
 * Phiên bản schema được nhận biết từ sự có mặt của bảng `visits`. Chỉ số không tính được ở schema hiện tại bị coi là LỖI (bản cũ từng bỏ qua âm thầm nên có lần kiểm chứng rỗng).
 */
require("dotenv").config({ quiet: true });
const fs = require("fs");
const db = require("../src/models");

const rows = async (sql) => (await db.sequelize.query(sql))[0];
const one = async (sql) => Number(Object.values((await rows(sql))[0])[0]);
const kv = async (sql) => Object.fromEntries((await rows(sql)).map((r) => [String(r.k), Number(r.n)]));
const hasTable = async (name) => (await rows(`SHOW TABLES LIKE '${name}'`)).length > 0;
const hasColumn = async (table, col) => (await rows(`SHOW COLUMNS FROM ${table} LIKE '${col}'`)).length > 0;
// Tên bảng/cột của lượt khám đổi ở pha 4b (queue_tickets -> visits); các chỉ số dùng hàm này để đúng ở cả hai schema
const visitTable = async () => ((await hasTable("visits")) ? "visits" : "queue_tickets");
const dateCol = async () => ((await hasTable("visits")) ? "visit_date" : "ticket_date");
const apptCol = async () => ((await hasTable("visits")) ? "appointment_id" : "booking_id");
const patientCol = async () => ((await hasTable("visits")) ? "patient_id" : "patient_profile_id");
const slotTable = async () => ((await hasTable("appointment_slots")) ? "appointment_slots" : "schedules");
const capCol = async () => ((await hasTable("appointment_slots")) ? "capacity" : "max_patients");
const apptTable = async () => ((await hasTable("appointments")) ? "appointments" : "bookings");

/** Mỗi chỉ số: { v2: async () => giá trị, v3: async () => giá trị } (giá trị là số hoặc object phẳng chuỗi→số). */
const METRICS = {
  // --- danh mục / con người
  users_by_role: { v2: () => kv("SELECT role_code k, COUNT(*) n FROM users WHERE deleted_at IS NULL GROUP BY role_code") },
  doctors: { v2: () => one("SELECT COUNT(*) FROM doctor_profiles") },
  rooms: { v2: () => one("SELECT COUNT(*) FROM rooms") },
  rooms_active: { v2: () => one("SELECT COUNT(*) FROM rooms WHERE is_active = 1") },
  doctors_by_specialty: { v2: () => kv("SELECT specialty_id k, COUNT(*) n FROM doctor_profiles GROUP BY specialty_id") },
  /** Nội dung giới thiệu bệnh viện. Trước pha 6b: phòng khám được giữ (nhiều phòng+bác sĩ nhất, hoà thì id nhỏ nhất); từ 6b: hospital_profile. */
  hospital_content: {
    v2: async () => {
      const shape = (r) => ({ present: r.length ? 1 : 0, translations: r.length ? Number(r[0].tr) : 0, name_vi_len: r.length ? Number(r[0].nl || 0) : 0, content_len: r.length ? Number(r[0].cl || 0) : 0, phone_len: r.length ? Number(r[0].pl || 0) : 0 });
      if (await hasTable("hospital_profile")) {
        return shape(await rows(`SELECT (SELECT COUNT(*) FROM hospital_profile_translations) tr,
          (SELECT LENGTH(name) FROM hospital_profile_translations WHERE lang = 'vi') nl,
          (SELECT SUM(COALESCE(LENGTH(content_html),0)) FROM hospital_profile_translations) cl, LENGTH(h.phone_number) pl FROM hospital_profile h`));
      }
      return shape(await rows(`SELECT (SELECT COUNT(*) FROM clinic_translations t WHERE t.clinic_id = c.id) tr,
          (SELECT LENGTH(name) FROM clinic_translations t WHERE t.clinic_id = c.id AND lang = 'vi') nl,
          (SELECT SUM(COALESCE(LENGTH(content_html),0)) FROM clinic_translations t WHERE t.clinic_id = c.id) cl, LENGTH(c.phone_number) pl
          FROM clinics c ORDER BY (SELECT COUNT(*) FROM rooms r WHERE r.clinic_id = c.id) + (SELECT COUNT(*) FROM doctor_profiles d WHERE d.clinic_id = c.id) DESC, c.id ASC LIMIT 1`));
    },
  },
  /** Người được khám: hồ sơ bệnh nhân (chưa xoá) + mỗi người vãng lai phân biệt theo (tên, SĐT). v3: bảng patients. */
  patients: {
    v2: async () => {
      // Sau pha 1 bảng patients đã thay patient_profiles (và đã gồm cả người vãng lai)
      if (await hasTable("patients")) return one("SELECT COUNT(*) FROM patients WHERE deleted_at IS NULL");
      return (
        (await one("SELECT COUNT(*) FROM patient_profiles WHERE deleted_at IS NULL")) +
        (await one("SELECT COUNT(*) FROM (SELECT DISTINCT walk_in_name, COALESCE(walk_in_phone,'') FROM queue_tickets WHERE booking_id IS NULL AND walk_in_name IS NOT NULL) w"))
      );
    },
  },
  /** Bất biến từ pha 1: mọi vé vãng lai phải gắn một bệnh nhân (trước pha 1 luôn tính là 0 để không báo giả). */
  walk_in_tickets_without_patient: {
    v2: async () => ((await hasTable("patients")) ? one(`SELECT COUNT(*) FROM ${await visitTable()} WHERE ${await apptCol()} IS NULL AND ${await patientCol()} IS NULL`) : 0),
  },
  /** Người có tài khoản (mọi hồ sơ cũ đều phải còn liên kết). Trước pha 1 = số hồ sơ chưa xoá. */
  patients_with_account: {
    v2: async () => ((await hasTable("account_patients")) ? one("SELECT COUNT(DISTINCT p.id) FROM patients p JOIN account_patients a ON a.patient_id = p.id WHERE p.deleted_at IS NULL") : one("SELECT COUNT(*) FROM patient_profiles WHERE deleted_at IS NULL")),
  },

  // --- đặt lịch (nhóm theo ý nghĩa, không theo mã S1–S6). Tự nhận biết schema: trước pha 3 (bookings.status_code), pha 3a (bookings.status), pha 3b (appointments)
  appointments_by_state: {
    v2: async () => {
      const t = await apptTable();
      if (await hasColumn(t, "status")) {
        return kv(`SELECT CASE status WHEN 'EXPIRED' THEN 'CANCELLED' WHEN 'NO_SHOW' THEN 'CANCELLED' ELSE status END k, COUNT(*) n FROM ${t} GROUP BY k`);
      }
      return kv(`SELECT CASE status_code WHEN 'S1' THEN 'HELD' WHEN 'S2' THEN 'CONFIRMED' WHEN 'S4' THEN 'CANCELLED' ELSE 'FULFILLED' END k, COUNT(*) n FROM ${t} GROUP BY k`);
    },
  },
  /** Chi tiết lý do không còn hiệu lực (chỉ có từ pha 3a: CANCELLED / EXPIRED / NO_SHOW); trước đó suy ra từ cancel_reason. */
  appointments_closed_reason: {
    v2: async () => {
      const t = await apptTable();
      if (await hasColumn(t, "status")) return kv(`SELECT status k, COUNT(*) n FROM ${t} WHERE status IN ('CANCELLED','EXPIRED','NO_SHOW') GROUP BY status`);
      return kv(`SELECT CASE cancel_reason WHEN 'HOLD_EXPIRED' THEN 'EXPIRED' WHEN 'NO_SHOW' THEN 'NO_SHOW' ELSE 'CANCELLED' END k, COUNT(*) n FROM ${t} WHERE status_code = 'S4' GROUP BY k`);
    },
  },
  /** Mỗi slot không được giữ chỗ quá sức chứa (bất biến, phải luôn = 0). */
  overbooked_slots: {
    v2: async () => {
      const t = await apptTable();
      const holding = (await hasColumn(t, "status")) ? "b.status IN ('HELD','CONFIRMED','FULFILLED')" : "b.status_code IN ('S1','S2','S3','S5','S6')";
      const st = await slotTable();
      const cap = await capCol();
      return one(`SELECT COUNT(*) FROM (SELECT s.id FROM ${st} s JOIN ${t} b ON b.doctor_id = s.doctor_id AND b.work_date = s.work_date AND b.time_code = s.time_code
                   AND ${holding} GROUP BY s.id, s.${cap} HAVING COUNT(*) > s.${cap}) x`);
    },
  },
  // Slot (khung giờ làm việc của bác sĩ): số lượng, tổng sức chứa, số slot đóng, số lịch hẹn đang giữ chỗ — cùng ý nghĩa ở hai schema (pha 2 bỏ cột đếm)
  slots: { v2: async () => one(`SELECT COUNT(*) FROM ${await slotTable()}`) },
  slot_capacity: { v2: async () => one(`SELECT COALESCE(SUM(${await capCol()}),0) FROM ${await slotTable()}`) },
  slots_closed: {
    v2: async () => ((await hasTable("appointment_slots")) ? one("SELECT COUNT(*) FROM appointment_slots WHERE is_closed = 1") : one("SELECT COUNT(*) FROM schedules WHERE status = 'closed'")),
  },
  slot_holders: {
    v2: async () => {
      const t = await apptTable();
      const holding = (await hasColumn(t, "status")) ? "status IN ('HELD','CONFIRMED','FULFILLED')" : "status_code IN ('S1','S2','S3','S5','S6')";
      return one(`SELECT COUNT(*) FROM ${t} WHERE ${holding}`);
    },
  },
  /** Mọi slot dùng khung giờ có giờ hợp lệ (v3: tham chiếu time_slots bằng khoá ngoại; ở v2 so với meta JSON) — bất biến = 0. */
  slots_without_time: {
    v2: async () => ((await hasTable("time_slots"))
      ? one("SELECT COUNT(*) FROM appointment_slots s LEFT JOIN time_slots t ON t.code = s.time_code WHERE t.code IS NULL")
      : one("SELECT COUNT(*) FROM schedules s LEFT JOIN reference_codes r ON r.code = s.time_code AND r.type = 'TIME' WHERE r.code IS NULL")),
  },

  // --- lượt khám / hàng đợi
  visits_by_status: {
    v2: async () => kv(`SELECT CASE status WHEN 'DONE' THEN 'COMPLETED' ELSE status END k, COUNT(*) n FROM ${await visitTable()} GROUP BY k`),
  },
  visits_by_source: { v2: async () => kv(`SELECT CASE source WHEN 'BOOKED' THEN 'APPOINTMENT' ELSE source END k, COUNT(*) n FROM ${await visitTable()} GROUP BY k`) },
  /** Mức ưu tiên (ELDERLY của mô hình cũ = PRIORITY của mô hình mới). */
  visits_by_priority: { v2: async () => kv(`SELECT CASE priority WHEN 'ELDERLY' THEN 'PRIORITY' ELSE priority END k, COUNT(*) n FROM ${await visitTable()} GROUP BY k`) },
  visit_events: { v2: () => one("SELECT COUNT(*) FROM queue_events") },
  ai_predictions: { v2: () => one("SELECT COUNT(*) FROM ai_predictions") },
  /** Số vé không trùng (phòng, ngày, ca, số thứ tự) — bất biến, phải luôn = 0. */
  duplicate_queue_numbers: {
    v2: async () => one(`SELECT COUNT(*) FROM (SELECT 1 FROM ${await visitTable()} GROUP BY room_id, ${await dateCol()}, shift, seq HAVING COUNT(*) > 1) x`),
  },

  // --- pha 4a: cấu trúc lượt khám (chỉ có nghĩa SAU migration 4a; trước đó luôn trả 0 để không báo giả)
  /** Số lần gọi số đã ghi: trước 4a đếm sự kiện CALL, sau 4a đếm visit_calls — hai số này phải bằng nhau. */
  calls_logged: {
    v2: async () => ((await hasTable("visit_calls")) ? one("SELECT COUNT(*) FROM visit_calls") : one("SELECT COUNT(*) FROM queue_events WHERE event_type = 'CALL'")),
  },
  /** Bất biến (phải = 0): bộ đếm số thứ tự không được thấp hơn số lớn nhất đã cấp. */
  counters_behind: {
    v2: async () => ((await hasTable("queue_counters"))
      ? one(`SELECT COUNT(*) FROM (SELECT t.room_id FROM ${await visitTable()} t LEFT JOIN queue_counters c ON c.room_id = t.room_id AND c.visit_date = t.${await dateCol()} AND c.shift = t.shift
               GROUP BY t.room_id, t.${await dateCol()}, t.shift, c.last_seq HAVING c.last_seq IS NULL OR c.last_seq < MAX(t.seq)) x`)
      : 0),
  },
  /** Bất biến (phải = 0): mọi lượt khám đều có bệnh nhân. */
  visits_without_patient: {
    v2: async () => ((await hasTable("visit_calls")) ? one(`SELECT COUNT(*) FROM ${await visitTable()} WHERE ${await patientCol()} IS NULL`) : 0),
  },
  /** Bất biến (phải = 0): ưu tiên khác NORMAL phải có lý do; cấp cứu phải có người phân loại và ghi chú. */
  priority_without_reason: {
    v2: async () => ((await hasTable("priority_reasons")) ? one(`SELECT COUNT(*) FROM ${await visitTable()} WHERE priority <> 'NORMAL' AND priority_reason_code IS NULL`) : 0),
  },
  emergency_without_triage: {
    v2: async () => ((await hasTable("priority_reasons")) ? one(`SELECT COUNT(*) FROM ${await visitTable()} WHERE priority = 'EMERGENCY' AND (triage_note IS NULL OR triaged_at IS NULL)`) : 0),
  },
  /** Phân bố lý do ưu tiên (trước 4a suy từ ngày sinh để so được). */
  priority_reasons_used: {
    v2: async () => ((await hasTable("priority_reasons"))
      ? kv(`SELECT priority_reason_code k, COUNT(*) n FROM ${await visitTable()} WHERE priority_reason_code IS NOT NULL GROUP BY priority_reason_code`)
      : kv(`SELECT CASE WHEN t.priority = 'EMERGENCY' THEN 'CRITICAL'
                          WHEN p.date_of_birth IS NOT NULL AND TIMESTAMPDIFF(YEAR, p.date_of_birth, t.ticket_date) >= 65 THEN 'ELDERLY'
                          WHEN p.date_of_birth IS NOT NULL AND TIMESTAMPDIFF(YEAR, p.date_of_birth, t.ticket_date) <= 6 THEN 'CHILD'
                          ELSE 'OTHER_PRIORITY' END k, COUNT(*) n
                     FROM queue_tickets t LEFT JOIN patients p ON p.id = t.patient_profile_id WHERE t.priority <> 'NORMAL' GROUP BY k`)),
  },

  // --- tiền. Trước pha 5a: bảng payments (mỗi dòng một hoá đơn). Từ pha 5a: invoices + invoice_items + payments (giao dịch)
  invoices_by_state: {
    v2: async () => ((await hasTable("invoices"))
      ? kv("SELECT status k, COUNT(*) n FROM invoices GROUP BY status")
      : kv("SELECT IF(paid_at IS NULL, 'UNPAID', 'PAID') k, COUNT(*) n FROM payments GROUP BY k")),
  },
  invoiced_amount: {
    v2: async () => ((await hasTable("invoices")) ? one("SELECT COALESCE(SUM(total),0) FROM invoices") : one("SELECT COALESCE(SUM(amount),0) FROM payments")),
  },
  paid_amount: {
    v2: async () => ((await hasTable("invoices")) ? one("SELECT COALESCE(SUM(amount),0) FROM payments") : one("SELECT COALESCE(SUM(amount),0) FROM payments WHERE paid_at IS NOT NULL")),
  },
  /** Trạng thái thu tiền của lịch hẹn ĐÃ KHÁM: PAID / NOT_PAID (chưa thu hoặc chưa có hoá đơn) / NONE (chưa khám). Gộp S3+S6 cũ thành NOT_PAID. */
  appointments_by_payment_state: {
    v2: async () => {
      const t = await apptTable();
      if (await hasTable("invoices")) {
        return kv(`SELECT CASE WHEN a.status <> 'FULFILLED' THEN 'NONE' WHEN i.status = 'PAID' THEN 'PAID' ELSE 'NOT_PAID' END k, COUNT(*) n
                     FROM ${t} a LEFT JOIN visits v ON v.appointment_id = a.id LEFT JOIN invoices i ON i.visit_id = v.id GROUP BY k`);
      }
      return kv(`SELECT CASE billing_stage WHEN 'PAID' THEN 'PAID' WHEN 'NONE' THEN 'NONE' ELSE 'NOT_PAID' END k, COUNT(*) n FROM ${t} GROUP BY k`);
    },
  },
  /** Bất biến (phải = 0) từ pha 5a. */
  invoice_total_mismatch: {
    v2: async () => ((await hasTable("invoices"))
      ? one("SELECT COUNT(*) FROM (SELECT i.id FROM invoices i LEFT JOIN invoice_items x ON x.invoice_id = i.id GROUP BY i.id, i.total HAVING COALESCE(SUM(x.line_total),0) <> i.total) q")
      : 0),
  },
  paid_invoice_without_payment: {
    v2: async () => ((await hasTable("invoices"))
      ? one("SELECT COUNT(*) FROM (SELECT i.id FROM invoices i LEFT JOIN payments p ON p.invoice_id = i.id WHERE i.status = 'PAID' GROUP BY i.id, i.total HAVING COALESCE(SUM(p.amount),0) < i.total) q")
      : 0),
  },
  unpaid_invoice_with_full_payment: {
    v2: async () => ((await hasTable("invoices"))
      ? one("SELECT COUNT(*) FROM (SELECT i.id FROM invoices i JOIN payments p ON p.invoice_id = i.id WHERE i.status = 'UNPAID' GROUP BY i.id, i.total HAVING SUM(p.amount) >= i.total AND i.total > 0) q")
      : 0),
  },
  // Bệnh án: trước pha 5b là medical_records; sau đó là encounters (+ bệnh án mồ côi không gắn lượt khám nào ở lại bảng lưu)
  medical_records: {
    v2: async () => ((await hasTable("encounters"))
      ? one("SELECT (SELECT COUNT(*) FROM encounters) + (SELECT COUNT(*) FROM legacy_medical_records WHERE booking_id IS NULL)")
      : one("SELECT COUNT(*) FROM medical_records")),
  },
  // Đơn thuốc: số dòng và tổng tiền (số lượng × đơn giá) — từ JSON của bệnh án cũ, hoặc từ prescription_items sau pha 5b
  prescription_lines: { v2: async () => (await prescriptionStats()).lines },
  prescription_amount: { v2: async () => (await prescriptionStats()).amount },
};

async function prescriptionStats() {
  if (await hasTable("prescription_items")) {
    const [r] = await rows("SELECT COUNT(*) n, COALESCE(SUM(quantity * unit_price),0) amt FROM prescription_items");
    const orphan = await legacyOrphanPrescription();
    return { lines: Number(r.n) + orphan.lines, amount: Number(r.amt) + orphan.amount };
  }
  return jsonPrescription("SELECT description FROM medical_records");
}
async function legacyOrphanPrescription() {
  return jsonPrescription("SELECT description FROM legacy_medical_records WHERE booking_id IS NULL");
}
async function jsonPrescription(sql) {
  let lines = 0, amount = 0;
  for (const r of await rows(sql)) {
    let d = null;
    try { d = r.description ? JSON.parse(r.description) : null; } catch (e) { d = null; }
    for (const m of (d && Array.isArray(d.prescription) ? d.prescription : [])) {
      if (!m || !(m.name || m.label)) continue;
      lines++;
      amount += Math.max(1, Math.floor(Number(m.quantity) || 1)) * Math.max(0, Math.round(Number(m.price) || 0));
    }
  }
  return { lines, amount };
}

const snapshot = async () => {
  const version = (await hasTable("visits")) ? "v3" : "v2";
  const out = { schema: version, takenAt: new Date().toISOString(), metrics: {}, skipped: [] };
  for (const [name, m] of Object.entries(METRICS)) {
    const impl = m[version] || m.v2; // các chỉ số tự nhận biết schema (v2 = cách tính thích ứng), chưa có cách riêng cho v3
    if (!impl) { out.skipped.push(name); continue; }
    out.metrics[name] = await impl();
  }
  return out;
};

const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
const sortKeys = (v) => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, n]) => n !== 0).sort(([x], [y]) => x.localeCompare(y))) : v);

(async () => {
  try {
    const now = await snapshot();
    const saveTo = process.argv.indexOf("--save") >= 0 ? process.argv[process.argv.indexOf("--save") + 1] : null;
    const cmpWith = process.argv.indexOf("--compare") >= 0 ? process.argv[process.argv.indexOf("--compare") + 1] : null;

    if (saveTo) { fs.writeFileSync(saveTo, JSON.stringify(now, null, 2)); console.log(`Đã lưu ${Object.keys(now.metrics).length} chỉ số (schema ${now.schema}) -> ${saveTo}`); }

    if (cmpWith) {
      const before = JSON.parse(fs.readFileSync(cmpWith, "utf8"));
      let bad = 0;
      console.log(`So sánh: trước (schema ${before.schema}, ${before.takenAt}) ↔ nay (schema ${now.schema})`);
      for (const name of Object.keys(before.metrics)) {
        if (!(name in now.metrics)) { bad++; console.log(`  ✗  ${name}: không tính được ở schema ${now.schema} — kiểm chứng KHÔNG hợp lệ`); continue; }
        const ok = same(before.metrics[name], now.metrics[name]);
        if (!ok) bad++;
        console.log(`  ${ok ? "✓" : "✗"}  ${name}${ok ? "" : `: trước ${JSON.stringify(before.metrics[name])} ≠ nay ${JSON.stringify(now.metrics[name])}`}`);
      }
      for (const name of ["overbooked_slots", "duplicate_queue_numbers", "walk_in_tickets_without_patient", "invoice_total_mismatch", "paid_invoice_without_payment", "unpaid_invoice_with_full_payment"]) if (now.metrics[name]) { bad++; console.log(`  ✗  bất biến ${name} phải bằng 0 nhưng là ${now.metrics[name]}`); }
      console.log(bad ? `\n❌ ${bad} chỉ số lệch` : "\n✅ Mọi chỉ số khớp");
      process.exitCode = bad ? 1 : 0;
    } else if (!saveTo) {
      console.log(`Schema ${now.schema}:`);
      for (const [k, v] of Object.entries(now.metrics)) console.log(`  ${k.padEnd(26)} ${JSON.stringify(v)}`);
    }
  } catch (e) {
    console.error("❌", e.message);
    process.exitCode = 1;
  } finally {
    await db.sequelize.close();
  }
})();
