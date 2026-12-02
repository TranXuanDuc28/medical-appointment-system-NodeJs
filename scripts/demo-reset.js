/**
 * ĐẶT LẠI DỮ LIỆU DEMO về trạng thái sạch để thử/trình diễn từ đầu (idempotent, chạy lại nhiều lần được).
 *   node scripts/demo-reset.js            -> chỉ in kế hoạch (dry-run), KHÔNG xoá gì
 *   node scripts/demo-reset.js --yes      -> thực hiện   (npm run demo:reset -- --yes)
 *   docker compose exec api node scripts/demo-reset.js --yes
 *
 * Làm gì:
 *   1. Xoá TOÀN BỘ vé hàng đợi của HÔM NAY (cùng sự kiện, dự đoán AI và hoá đơn vãng lai của các vé đó)
 *   2. Xoá lịch hẹn hôm nay của hai bệnh nhân demo (benhnhan1/2) rồi trả lại chỗ trống của khung giờ
 *   3. Dọn dữ liệu rác do các bài test để lại (người dùng có email bắt đầu bằng qtest- hoặc aitest-, phòng có mã bắt đầu bằng QT, AI, QS, QB)
 *   4. Chạy lại seed-demo: tạo lịch hẹn demo hôm nay đúng khung giờ của ca hiện tại, làm mới lịch trực 7 ngày
 * KHÔNG đụng: tài khoản, bác sĩ, phòng, lịch hẹn của người dùng khác, và dữ liệu các ngày khác.
 * CHỈ dùng cho demo/dev. Từ chối chạy khi NODE_ENV=production hoặc khi không thấy tài khoản demo.
 */
require("dotenv").config({ quiet: true });
const path = require("path");
const { execFileSync } = require("child_process");
const db = require("../src/models");
const { todayDate } = require("../src/utils/dateKey");

const DEMO_PATIENTS = ["benhnhan1@demo.local", "benhnhan2@demo.local"];
const apply = process.argv.includes("--yes");

const q = async (sql, t) => (await db.sequelize.query(sql, { transaction: t }))[0];
const count = async (sql, t) => Number((await q(sql, t))[0].n);
const del = async (sql, t) => {
  const [, meta] = await db.sequelize.query(sql, { transaction: t });
  return (meta && (meta.affectedRows ?? meta)) || 0;
};
/** Xoá giao dịch + dòng + hoá đơn của các lượt khám (visitIdsSql = câu SELECT id FROM visits ...): hoá đơn/giao dịch tham chiếu lượt khám kiểu RESTRICT. */
const delInvoices = async (visitIdsSql, t) => {
  await del(`DELETE FROM encounters WHERE visit_id IN (${visitIdsSql})`, t); // bệnh án (dòng thuốc xoá theo CASCADE)
  const inv = `SELECT id FROM invoices WHERE visit_id IN (${visitIdsSql})`;
  await del(`DELETE FROM payments WHERE invoice_id IN (${inv})`, t);
  await del(`DELETE FROM invoice_items WHERE invoice_id IN (${inv})`, t);
  return del(`DELETE FROM invoices WHERE visit_id IN (${visitIdsSql})`, t);
};

(async () => {
  try {
    if (process.env.NODE_ENV === "production") throw new Error("Từ chối chạy khi NODE_ENV=production");
    const today = todayDate();

    const demo = await q(`SELECT id, email FROM users WHERE email IN (${DEMO_PATIENTS.map((e) => `'${e}'`).join(",")})`);
    if (demo.length < DEMO_PATIENTS.length) throw new Error("Không thấy tài khoản demo (benhnhan1/2@demo.local). Chạy `node scripts/seed-demo.js` trước.");
    const demoIds = demo.map((d) => Number(d.id)).join(",");

    // Bọc trong bảng dẫn xuất: MySQL không cho DELETE ... WHERE id IN (SELECT ... FROM cùng bảng) (lỗi 1093)
    const debrisUsers = "SELECT id FROM (SELECT id FROM users WHERE email LIKE 'qtest-%' OR email LIKE 'aitest-%') du";
    const debrisRooms = "SELECT id FROM (SELECT id FROM rooms WHERE code LIKE 'QT%' OR code LIKE 'AI%' OR code LIKE 'QS%' OR code LIKE 'QB%') dr";
    const todayTickets = `SELECT id FROM visits WHERE visit_date = '${today}'`;

    const plan = {
      "vé hàng đợi hôm nay": await count(`SELECT COUNT(*) n FROM visits WHERE visit_date = '${today}'`),
      "hoá đơn hôm nay": await count(`SELECT COUNT(*) n FROM invoices WHERE visit_id IN (${todayTickets})`),
      "lịch hẹn demo hôm nay": await count(`SELECT COUNT(*) n FROM appointments WHERE booked_by_user_id IN (${demoIds}) AND work_date = '${today}'`),
      "người dùng rác của test": await count(`SELECT COUNT(*) n FROM (${debrisUsers}) x`),
      "phòng rác của test": await count(`SELECT COUNT(*) n FROM (${debrisRooms}) x`),
    };
    console.log(`Ngày ${today} – kế hoạch đặt lại dữ liệu demo:`);
    for (const [k, v] of Object.entries(plan)) console.log(`  ${String(v).padStart(5)}  ${k}`);
    if (!apply) {
      console.log("\n(dry-run) chưa xoá gì. Chạy lại với --yes để thực hiện.");
      return;
    }

    await db.sequelize.transaction(async (t) => {
      // 1. Hàng đợi hôm nay (sự kiện + dự đoán AI xoá theo vé nhờ ON DELETE CASCADE; hoá đơn vãng lai là RESTRICT nên xoá trước)
      await delInvoices(todayTickets, t);
      await del(`DELETE FROM visits WHERE visit_date = '${today}'`, t);
      await del(`DELETE FROM queue_counters WHERE visit_date = '${today}'`, t); // số thứ tự bắt đầu lại từ 001

      // 2. Lịch hẹn demo hôm nay: xoá, rồi tính lại số chỗ đã giữ của các khung giờ bị ảnh hưởng (chỉ HELD/CONFIRMED/FULFILLED giữ chỗ)
      const slots = await q(`SELECT DISTINCT doctor_id, time_code FROM appointments WHERE booked_by_user_id IN (${demoIds}) AND work_date = '${today}'`, t);
      await delInvoices(`SELECT id FROM visits WHERE appointment_id IN (SELECT id FROM appointments WHERE booked_by_user_id IN (${demoIds}) AND work_date = '${today}')`, t);
      await del(`DELETE FROM visits WHERE appointment_id IN (SELECT id FROM appointments WHERE booked_by_user_id IN (${demoIds}) AND work_date = '${today}')`, t);
      await del(`DELETE FROM appointments WHERE booked_by_user_id IN (${demoIds}) AND work_date = '${today}'`, t);
      for (const s of slots) {
        await del(
          `UPDATE schedules SET current_patients = (SELECT COUNT(*) FROM appointments WHERE doctor_id = ${Number(s.doctor_id)} AND work_date = '${today}' AND time_code = '${String(s.time_code).replace(/'/g, "")}' AND status IN ('HELD','CONFIRMED','FULFILLED')),
               status = IF(status = 'booked' AND current_patients < max_patients, 'available', status)
           WHERE doctor_id = ${Number(s.doctor_id)} AND work_date = '${today}' AND time_code = '${String(s.time_code).replace(/'/g, "")}'`, t
        );
      }

      // 3. Dữ liệu rác của test (vé của phòng test + lịch hẹn của người dùng test đã bị xoá ở bước 1 nếu thuộc hôm nay; xoá nốt phần còn lại)
      await delInvoices(`SELECT id FROM visits WHERE room_id IN (${debrisRooms})`, t);
      await del(`DELETE FROM visits WHERE room_id IN (${debrisRooms})`, t);
      await delInvoices(`SELECT id FROM visits WHERE appointment_id IN (SELECT id FROM appointments WHERE booked_by_user_id IN (${debrisUsers}) OR doctor_id IN (${debrisUsers}))`, t);
      await del(`DELETE FROM visits WHERE appointment_id IN (SELECT id FROM appointments WHERE booked_by_user_id IN (${debrisUsers}) OR doctor_id IN (${debrisUsers}))`, t);
      await del(`DELETE FROM appointments WHERE booked_by_user_id IN (${debrisUsers}) OR doctor_id IN (${debrisUsers})`, t);
      await del(`DELETE FROM schedules WHERE doctor_id IN (${debrisUsers}) OR room_id IN (${debrisRooms})`, t);
      await del(`DELETE FROM rooms WHERE id IN (${debrisRooms})`, t);
      // (liên kết tài khoản–bệnh nhân xoá theo người dùng nhờ ON DELETE CASCADE)
      await del(`DELETE FROM users WHERE id IN (${debrisUsers})`, t); // hồ sơ bác sĩ test xoá theo (ON DELETE CASCADE)
      // Bệnh nhân (kể cả vãng lai) không còn tài khoản/vé/lịch hẹn/bệnh án nào tham chiếu
      await del(`DELETE p FROM patients p LEFT JOIN account_patients a ON a.patient_id = p.id LEFT JOIN visits t2 ON t2.patient_id = p.id LEFT JOIN appointments b ON b.patient_id = p.id WHERE a.id IS NULL AND t2.id IS NULL AND b.id IS NULL`, t);
      // Chuyên khoa tạm do test cân bằng tải tạo ra: không có bản dịch và không ai tham chiếu
      await del(
        `DELETE FROM specialties WHERE id NOT IN (SELECT specialty_id FROM specialty_translations)
           AND id NOT IN (SELECT specialty_id FROM doctor_profiles) AND id NOT IN (SELECT specialty_id FROM rooms WHERE specialty_id IS NOT NULL)`, t
      );
    });
    console.log("\nĐã dọn xong. Chạy lại seed-demo để tạo lịch hẹn demo hôm nay…");
  } catch (e) {
    console.error("❌ Đặt lại dữ liệu demo lỗi:", e.message);
    process.exitCode = 1;
    return;
  } finally {
    await db.sequelize.close();
  }
  if (apply) {
    // Chạy ở tiến trình riêng vì seed-demo tự đóng kết nối và dùng cùng mô-đun models
    execFileSync(process.execPath, [path.join(__dirname, "seed-demo.js")], { stdio: "inherit", env: process.env });
    console.log("\n✅ Dữ liệu demo đã ở trạng thái sạch: hàng đợi trống, 2 bệnh nhân demo có lịch hôm nay chưa check-in.");
  }
})();
