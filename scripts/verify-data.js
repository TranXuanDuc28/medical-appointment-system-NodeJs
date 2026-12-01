/**
 * ĐỐI CHIẾU DỮ LIỆU TRƯỚC/SAU mỗi pha thiết kế lại v3 — theo chỉ số NGHIỆP VỤ, không theo tên bảng
 * (nên so được mô hình cũ với mô hình mới).
 *
 *   node scripts/verify-data.js --save truoc-pha1.json      -> chụp các chỉ số hiện tại
 *   node scripts/verify-data.js --compare truoc-pha1.json   -> chụp lại rồi so; thoát mã 1 nếu có chỉ số lệch
 *   node scripts/verify-data.js                              -> chỉ in các chỉ số hiện tại
 *
 * Mỗi chỉ số có hai cách tính: `v2` (schema hiện tại) và `v3` (schema đích, bổ sung dần ở từng pha).
 * Phiên bản schema được nhận biết từ sự có mặt của bảng `visits`. Chỉ số chưa có cách tính ở schema hiện tại sẽ bị bỏ qua
 * (in cảnh báo) chứ không tính là lệch, để mỗi pha chỉ phải hiện thực hoá phần mình đổi.
 */
require("dotenv").config({ quiet: true });
const fs = require("fs");
const db = require("../src/models");

const rows = async (sql) => (await db.sequelize.query(sql))[0];
const one = async (sql) => Number(Object.values((await rows(sql))[0])[0]);
const kv = async (sql) => Object.fromEntries((await rows(sql)).map((r) => [String(r.k), Number(r.n)]));
const hasTable = async (name) => (await rows(`SHOW TABLES LIKE '${name}'`)).length > 0;
const hasColumn = async (table, col) => (await rows(`SHOW COLUMNS FROM ${table} LIKE '${col}'`)).length > 0;
const apptTable = async () => ((await hasTable("appointments")) ? "appointments" : "bookings");

/** Mỗi chỉ số: { v2: async () => giá trị, v3: async () => giá trị } (giá trị là số hoặc object phẳng chuỗi→số). */
const METRICS = {
  // --- danh mục / con người
  users_by_role: { v2: () => kv("SELECT role_code k, COUNT(*) n FROM users WHERE deleted_at IS NULL GROUP BY role_code") },
  doctors: { v2: () => one("SELECT COUNT(*) FROM doctor_profiles") },
  rooms: { v2: () => one("SELECT COUNT(*) FROM rooms") },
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
    v2: async () => ((await hasTable("patients")) ? one("SELECT COUNT(*) FROM queue_tickets WHERE booking_id IS NULL AND patient_profile_id IS NULL") : 0),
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
  /** Giai đoạn thu tiền của luồng cũ (S3 chờ thu / S6 chưa thanh toán / S5 đã thanh toán): phải được bảo toàn qua pha 3. */
  appointments_by_billing_stage: {
    v2: async () => {
      const t = await apptTable();
      if (await hasColumn(t, "billing_stage")) return kv(`SELECT billing_stage k, COUNT(*) n FROM ${t} GROUP BY k`);
      return kv(`SELECT CASE status_code WHEN 'S3' THEN 'EXAMINED' WHEN 'S6' THEN 'UNPAID' WHEN 'S5' THEN 'PAID' ELSE 'NONE' END k, COUNT(*) n FROM ${t} GROUP BY k`);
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
      return one(`SELECT COUNT(*) FROM (SELECT s.id FROM schedules s JOIN ${t} b ON b.doctor_id = s.doctor_id AND b.work_date = s.work_date AND b.time_code = s.time_code
                   AND ${holding} GROUP BY s.id, s.max_patients HAVING COUNT(*) > s.max_patients) x`);
    },
  },

  // --- lượt khám / hàng đợi
  visits_by_status: {
    v2: () => kv("SELECT CASE status WHEN 'DONE' THEN 'COMPLETED' ELSE status END k, COUNT(*) n FROM queue_tickets GROUP BY k"),
  },
  visits_by_source: { v2: () => kv("SELECT CASE source WHEN 'BOOKED' THEN 'APPOINTMENT' ELSE source END k, COUNT(*) n FROM queue_tickets GROUP BY k") },
  visit_events: { v2: () => one("SELECT COUNT(*) FROM queue_events") },
  ai_predictions: { v2: () => one("SELECT COUNT(*) FROM ai_predictions") },
  /** Số vé không trùng (phòng, ngày, ca, số thứ tự) — bất biến, phải luôn = 0. */
  duplicate_queue_numbers: {
    v2: () => one("SELECT COUNT(*) FROM (SELECT 1 FROM queue_tickets GROUP BY room_id, ticket_date, shift, seq HAVING COUNT(*) > 1) x"),
  },

  // --- tiền
  /** v2: payments (mỗi dòng một hoá đơn kèm trạng thái thu theo paid_at). v3: invoices + payments. */
  invoices_by_state: { v2: () => kv("SELECT IF(paid_at IS NULL, 'UNPAID', 'PAID') k, COUNT(*) n FROM payments GROUP BY k") },
  invoiced_amount: { v2: () => one("SELECT COALESCE(SUM(amount),0) FROM payments") },
  paid_amount: { v2: () => one("SELECT COALESCE(SUM(amount),0) FROM payments WHERE paid_at IS NOT NULL") },
  medical_records: { v2: () => one("SELECT COUNT(*) FROM medical_records") },
};

const snapshot = async () => {
  const version = (await hasTable("visits")) ? "v3" : "v2";
  const out = { schema: version, takenAt: new Date().toISOString(), metrics: {}, skipped: [] };
  for (const [name, m] of Object.entries(METRICS)) {
    if (!m[version]) { out.skipped.push(name); continue; }
    out.metrics[name] = await m[version]();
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
        if (!(name in now.metrics)) { console.log(`  ?  ${name}: chưa có cách tính ở schema ${now.schema} (bỏ qua)`); continue; }
        const ok = same(before.metrics[name], now.metrics[name]);
        if (!ok) bad++;
        console.log(`  ${ok ? "✓" : "✗"}  ${name}${ok ? "" : `: trước ${JSON.stringify(before.metrics[name])} ≠ nay ${JSON.stringify(now.metrics[name])}`}`);
      }
      for (const name of ["overbooked_slots", "duplicate_queue_numbers", "walk_in_tickets_without_patient"]) if (now.metrics[name]) { bad++; console.log(`  ✗  bất biến ${name} phải bằng 0 nhưng là ${now.metrics[name]}`); }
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
