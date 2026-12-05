/**
 * Sinh tài liệu CSDL từ schema THẬT (information_schema), để tài liệu không thể lệch khỏi migration.
 *   node scripts/gen-schema-doc.js            # ghi docs/CSDL_V3.md
 * Dùng biến môi trường DB_* như các script khác (nhớ trỏ đúng CSDL demo: xem docs/THIET_KE_V3.md).
 */
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const GROUPS = [
  ["Người dùng, phân quyền, nhật ký", ["users", "refresh_tokens", "device_tokens", "rbac_roles", "rbac_permissions", "rbac_role_permissions", "access_audit_logs", "app_settings", "notifications", "messages"]],
  ["Bệnh nhân và lịch hẹn", ["patients", "account_patients", "appointments", "appointment_reschedules", "appointment_slots", "time_slots"]],
  ["Hàng đợi và lượt khám", ["visits", "visit_calls", "queue_counters", "queue_events", "priority_reasons", "rooms"]],
  ["Khám bệnh, hoá đơn, thanh toán", ["encounters", "prescription_items", "medicines", "invoices", "invoice_items", "payments", "visit_feedback"]],
  ["AI và dự đoán thời gian chờ", ["ai_predictions", "ml_model_versions", "symptom_intakes", "health_assessments"]],
  ["Danh mục, nội dung giới thiệu", ["reference_codes", "specialties", "specialty_translations", "hospital_profile", "hospital_profile_translations", "facilities", "doctor_profiles", "doctor_profile_translations", "packages", "handbooks", "handbook_translations", "feedbacks", "questions", "question_options", "category_questions"]],
  ["Lưu trữ dữ liệu cũ", ["legacy_medical_records", "legacy_clinics", "legacy_clinic_translations", "legacy_clinic_links"]],
];

(async () => {
  const db = process.env.DB_DATABASE_NAME;
  const c = await mysql.createConnection({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: db });
  const q = async (sql, p) => (await c.query(sql, p))[0];
  const tables = await q("SELECT table_name n, table_comment cm FROM information_schema.tables WHERE table_schema=? AND table_type='BASE TABLE' AND table_name <> 'SequelizeMeta' ORDER BY 1", [db]);
  const cols = await q("SELECT table_name t, column_name n, column_type ty, is_nullable nu, column_default df, column_key k, extra ex, column_comment cm FROM information_schema.columns WHERE table_schema=? ORDER BY table_name, ordinal_position", [db]);
  const fks = await q(`SELECT k.table_name t, k.constraint_name n, GROUP_CONCAT(k.column_name ORDER BY k.ordinal_position) cs, k.referenced_table_name rt, GROUP_CONCAT(k.referenced_column_name ORDER BY k.ordinal_position) rcs, r.delete_rule dr
    FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r ON r.constraint_schema=k.table_schema AND r.constraint_name=k.constraint_name
    WHERE k.table_schema=? AND k.referenced_table_name IS NOT NULL GROUP BY k.table_name, k.constraint_name, k.referenced_table_name, r.delete_rule ORDER BY 1,2`, [db]);
  const uniq = await q("SELECT table_name t, index_name n, GROUP_CONCAT(column_name ORDER BY seq_in_index) cs FROM information_schema.statistics WHERE table_schema=? AND non_unique=0 AND index_name<>'PRIMARY' GROUP BY table_name, index_name ORDER BY 1,2", [db]);
  const checks = await q("SELECT tc.table_name t, cc.constraint_name n, cc.check_clause cl FROM information_schema.check_constraints cc JOIN information_schema.table_constraints tc ON tc.constraint_schema=cc.constraint_schema AND tc.constraint_name=cc.constraint_name WHERE cc.constraint_schema=? ORDER BY 1,2", [db]);
  const migs = await q("SELECT name FROM SequelizeMeta ORDER BY name");
  await c.end();

  const names = tables.map((t) => t.n);
  const grouped = new Set(GROUPS.flatMap((g) => g[1]));
  const loose = names.filter((n) => !grouped.has(n));
  const by = (arr, t) => arr.filter((x) => x.t === t);
  const esc = (s) => String(s == null ? "" : s).replace(/\|/g, "\\|").replace(/\n/g, " ");

  let md = `# Cơ sở dữ liệu v3 (sinh tự động từ schema thật)\n\n`;
  md += `> Tệp này do \`scripts/gen-schema-doc.js\` sinh từ \`information_schema\` của CSDL \`${db}\` sau ${migs.length} migration (mới nhất: \`${migs[migs.length - 1].name}\`). **Đừng sửa tay**; chạy lại script sau mỗi migration. Lý do thiết kế xem \`THIET_KE_V3.md\`.\n\n`;
  md += `- Số bảng: **${names.length}** (không tính \`SequelizeMeta\`); khoá ngoại: **${fks.length}**; ràng buộc CHECK: **${checks.length}**.\n`;
  md += `- Tên cột trong CSDL là snake_case; mã nguồn JS giữ tên cũ (ticket, timeType, bookingId…) qua ánh xạ \`field\` của Sequelize.\n\n`;

  md += `## 1. Sơ đồ quan hệ (ER) — mọi khoá ngoại thật\n\n`;
  for (const [gname, list] of GROUPS) {
    const inG = new Set(list.filter((n) => names.includes(n)));
    const rel = fks.filter((f) => inG.has(f.t));
    if (!rel.length) continue;
    md += `### ${gname}\n\n\`\`\`mermaid\nerDiagram\n`;
    const seen = new Set();
    for (const f of rel) {
      const key = `${f.rt}|${f.t}|${f.cs}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const nullable = f.cs.split(",").some((cn) => (by(cols, f.t).find((x) => x.n === cn) || {}).nu === "YES");
      md += `  ${f.rt} ${nullable ? "|o--o{" : "||--o{"} ${f.t} : "${f.cs}"\n`;
    }
    md += "```\n\n";
  }

  md += `## 2. Chi tiết từng bảng\n\n`;
  const order = [...GROUPS.map((g) => [g[0], g[1].filter((n) => names.includes(n))]), ...(loose.length ? [["Chưa phân nhóm", loose]] : [])];
  for (const [gname, list] of order) {
    md += `### ${gname}\n\n`;
    for (const t of list) {
      md += `#### \`${t}\`\n\n| Cột | Kiểu | Null | Mặc định | Ghi chú |\n|---|---|---|---|---|\n`;
      for (const col of by(cols, t)) {
        const notes = [col.k === "PRI" ? "PK" : "", /auto_increment/.test(col.ex) ? "tự tăng" : "", /GENERATED/i.test(col.ex) ? "cột sinh" : "", col.cm].filter(Boolean).join("; ");
        md += `| \`${col.n}\` | ${esc(col.ty)} | ${col.nu === "YES" ? "có" : "không"} | ${esc(col.df)} | ${esc(notes)} |\n`;
      }
      md += "\n";
      const extra = [];
      for (const f of by(fks, t)) extra.push(`- FK \`${f.cs}\` → \`${f.rt}(${f.rcs})\` (xoá: ${f.dr})`);
      for (const u of by(uniq, t)) extra.push(`- UNIQUE \`${u.n}\` (${u.cs})`);
      for (const k of by(checks, t)) extra.push(`- CHECK \`${k.n}\`: \`${esc(k.cl)}\``);
      if (extra.length) md += extra.join("\n") + "\n\n";
    }
  }
  md += `## 3. Danh sách migration đã áp dụng\n\n${migs.map((m) => `- \`${m.name}\``).join("\n")}\n`;

  const out = path.join(__dirname, "..", "docs", "CSDL_V3.md");
  fs.writeFileSync(out, md);
  console.log(`✅ ${out}: ${names.length} bảng, ${fks.length} FK, ${checks.length} CHECK${loose.length ? `; chưa phân nhóm: ${loose.join(", ")}` : ""}`);
})().catch((e) => { console.error(e); process.exit(1); });
