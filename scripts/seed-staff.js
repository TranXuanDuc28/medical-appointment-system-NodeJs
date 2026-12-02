/**
 * TẠO 4 TÀI KHOẢN NHÂN VIÊN hàng đợi cho CSDL đang trỏ ở .env: lễ tân, điều dưỡng, điều phối viên, màn hình TV.
 *
 *   node scripts/seed-staff.js          # xem trước
 *   node scripts/seed-staff.js --yes    # ghi thật
 *
 * Mật khẩu chung: DEMO_PASSWORD (mặc định Demo@12345). Chỉ THÊM: email đã tồn tại thì KHÔNG đụng (không đổi mật khẩu/vai trò),
 * nên không ảnh hưởng tài khoản thật. Không tạo bác sĩ/bệnh nhân/thu ngân.
 */
require("dotenv").config({ quiet: true });
const bcrypt = require("bcryptjs");
const db = require("../src/models");

const YES = process.argv.includes("--yes");
const PASSWORD = process.env.DEMO_PASSWORD || "Demo@12345";

const STAFF = [
  { email: "letan@demo.local", role: "R5", first: "Lễ tân", last: "Demo", screen: "/reception" },
  { email: "yta@demo.local", role: "R6", first: "Điều dưỡng", last: "Demo", screen: "/triage" },
  { email: "dieuphoi@demo.local", role: "R7", first: "Điều phối", last: "Demo", screen: "/coordinator" },
  { email: "tv@demo.local", role: "R8", first: "Màn hình", last: "Sảnh chờ", screen: "/tv" },
];

(async () => {
  try {
    console.log(`CSDL: ${process.env.DB_DATABASE_NAME} @ ${process.env.DB_HOST}:${process.env.DB_PORT}${YES ? "" : "   (XEM TRƯỚC, thêm --yes để ghi)"}`);
    const hash = bcrypt.hashSync(PASSWORD, 10);
    for (const a of STAFF) {
      const role = await db.sequelize.query("SELECT code FROM rbac_roles WHERE code = ?", { replacements: [a.role], type: db.Sequelize.QueryTypes.SELECT });
      if (!role.length) { console.log(`  ! ${a.email}: chưa có vai trò ${a.role} (chạy \`npm run db:migrate\`/\`db:seed\` trước) → bỏ qua`); continue; }
      const exists = await db.User.findOne({ where: { email: a.email }, paranoid: false, raw: true });
      if (exists) { console.log(`  = ${a.email}: đã có (vai ${exists.roleId}), giữ nguyên`); continue; }
      console.log(`  + ${a.email}  vai ${a.role}  → ${a.screen}`);
      if (YES) {
        await db.User.create({
          email: a.email, password: hash, firstName: a.first, lastName: a.last, roleId: a.role, isActive: true,
          tokenVersion: 0, phoneNumber: "0900000000", address: "Đà Nẵng",
        });
      }
    }
    if (YES) console.log(`Xong. Mật khẩu chung: ${PASSWORD}`);
  } catch (e) {
    console.error("❌", e.message);
    process.exitCode = 1;
  } finally {
    await db.sequelize.close();
  }
})();
