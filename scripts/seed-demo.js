/**
 * Seed DỮ LIỆU DEMO (idempotent: chạy lại nhiều lần không nhân đôi, và tự làm mới lịch từ hôm nay).
 *   node scripts/seed-demo.js
 * Tạo: 1 phòng khám, 3 chuyên khoa + phòng, 3 bác sĩ, mỗi vai trò 1 tài khoản (admin, lễ tân, điều phối viên,
 * thu ngân, y tá, màn hình TV), 2 bệnh nhân, lịch khám 7 ngày tới (T1–T8) và 2 lịch hẹn đã xác nhận hôm nay
 * (để thử check-in ngay). Mật khẩu chung: DEMO_PASSWORD (mặc định Demo@12345).
 * CHỈ dùng cho demo/dev. Không chạy trên dữ liệu thật.
 */
require("dotenv").config({ quiet: true });
const bcrypt = require("bcryptjs");
const db = require("../src/models");
const { todayDate } = require("../src/utils/dateKey");

const PASSWORD = process.env.DEMO_PASSWORD || "Demo@12345";
const hash = bcrypt.hashSync(PASSWORD, 10);

const ACCOUNTS = [
  { email: "admin@demo.local", role: "R1", first: "Quản trị", last: "Hệ thống" },
  { email: "letan@demo.local", role: "R5", first: "Lễ tân", last: "Demo" },
  { email: "dieuphoi@demo.local", role: "R7", first: "Điều phối", last: "Demo" },
  { email: "thungan@demo.local", role: "R4", first: "Thu ngân", last: "Demo" },
  { email: "yta@demo.local", role: "R6", first: "Y tá", last: "Demo" },
  { email: "tv@demo.local", role: "R8", first: "Màn hình", last: "Sảnh chờ" },
  { email: "benhnhan1@demo.local", role: "R3", first: "Nguyễn Văn", last: "An", gender: "M", dob: "1990-05-12" },
  { email: "benhnhan2@demo.local", role: "R3", first: "Trần Thị", last: "Bình", gender: "F", dob: "1950-03-02" }, // cao tuổi: thử ưu tiên
];
const SPECIALTIES = [
  { vi: "Nội tổng quát", en: "General Medicine", room: "P101", doctor: { email: "bacsi1@demo.local", first: "Lê Minh", last: "Khoa" } },
  { vi: "Tim mạch", en: "Cardiology", room: "P102", doctor: { email: "bacsi2@demo.local", first: "Phạm Thu", last: "Hà" } },
  { vi: "Nhi khoa", en: "Pediatrics", room: "P103", doctor: { email: "bacsi3@demo.local", first: "Võ Quốc", last: "Bảo" } },
];
const SLOTS = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8"];

const upsertUser = async (a) => {
  const [u] = await db.User.findOrCreate({
    where: { email: a.email }, paranoid: false,
    defaults: {
      password: hash, firstName: a.first, lastName: a.last, roleId: a.role, gender: a.gender || null, isActive: true,
      tokenVersion: 0, phoneNumber: "0900000000", address: "Đà Nẵng", positionId: a.role === "R2" ? "P0" : null,
    },
    raw: false,
  });
  await u.update({ password: hash, roleId: a.role, isActive: true, deletedAt: null }); // làm mới mật khẩu/trạng thái mỗi lần chạy
  return Number(u.id);
};

const dayStr = (offset) => new Date(Date.now() + offset * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });

(async () => {
  const out = { accounts: [] };
  try {
    // Bệnh viện (một cơ sở duy nhất, id = 1). Đã có thì giữ nguyên nội dung quản trị viên đã sửa.
    if (!(await db.HospitalProfile.findOne({ where: { id: 1 }, raw: true }))) {
      await db.HospitalProfile.create({ id: 1, phoneNumber: "0236 000 0000", isActive: true });
      await db.HospitalProfileTranslation.create({ hospitalId: 1, lang: "vi", name: "Bệnh viện Demo", address: "Đà Nẵng", description: "Dữ liệu demo" });
      await db.HospitalProfileTranslation.create({ hospitalId: 1, lang: "en", name: "Demo Hospital", address: "Da Nang", description: "Demo data" });
    }

    const today = todayDate();
    for (const sp of SPECIALTIES) {
      const t = await db.Specialty_Translation.findOne({ where: { name: sp.vi, lang: "vi" }, raw: true });
      let specialtyId;
      if (t) specialtyId = Number(t.specialtyId);
      else {
        const s = await db.Specialty.create({ sortOrder: 0, isActive: true });
        specialtyId = Number(s.id);
        await db.Specialty_Translation.create({ specialtyId, lang: "vi", name: sp.vi, description: sp.vi });
        await db.Specialty_Translation.create({ specialtyId, lang: "en", name: sp.en, description: sp.en });
      }
      let room = await db.Room.findOne({ where: { code: sp.room }, raw: false });
      if (!room) room = await db.Room.create({ specialtyId, code: sp.room, name: `Phòng khám ${sp.vi}`, floor: "1", isActive: true });

      const doctorId = await upsertUser({ ...sp.doctor, role: "R2" });
      const prof = await db.DoctorProfile.findOne({ where: { doctorId }, raw: true });
      if (!prof) await db.DoctorProfile.create({ doctorId, specialtyId, priceId: "PRI1", yearsOfExperience: 10, bookingCount: 0 });
      else await db.DoctorProfile.update({ specialtyId }, { where: { doctorId } });
      // Bản dịch hồ sơ bác sĩ (vi/en): thiếu thì trang chủ, danh sách bác sĩ và màn "Lịch hẹn của bác sĩ" không thấy bác sĩ demo (các API này nối bắt buộc với bản dịch)
      for (const [lang, spName] of [["vi", sp.vi], ["en", sp.en]]) {
        const has = await db.DoctorProfileTranslation.findOne({ where: { doctorId, lang }, raw: true });
        if (!has) await db.DoctorProfileTranslation.create({ doctorId, lang, note: lang === "vi" ? "Bác sĩ demo" : "Demo doctor", description: lang === "vi" ? `Bác sĩ chuyên khoa ${spName}` : `${spName} specialist`, contentMarkdown: "", contentHtml: "" });
      }
      sp.doctorId = doctorId;
      out.accounts.push({ email: sp.doctor.email, role: "R2 (bác sĩ)", extra: sp.vi });

      for (let d = 0; d < 7; d++) {
        for (const tc of SLOTS) {
          const where = { doctorId, workDate: dayStr(d), timeType: tc };
          const [s, made] = await db.Schedule.findOrCreate({ where, defaults: { maxNumber: 10, roomId: room.id }, raw: false });
          if (!made && !s.roomId) await s.update({ roomId: room.id });
        }
      }
    }

    // Tài khoản các vai trò + bệnh nhân (kèm hồ sơ SELF)
    const ids = {};
    for (const a of ACCOUNTS) {
      const id = await upsertUser(a);
      ids[a.email] = id;
      out.accounts.push({ email: a.email, role: a.role });
      if (a.role === "R3") {
        const has = await db.AccountPatient.findOne({ where: { userId: id, relationship: "SELF" }, raw: true });
        if (!has) {
          const person = await db.Patient.create({
            fullName: `${a.first} ${a.last}`, dateOfBirth: a.dob, gender: a.gender, phoneNumber: "0900000000", address: "Đà Nẵng",
          });
          await db.AccountPatient.create({ userId: id, patientId: person.id, relationship: "SELF" });
        }
      }
    }

    // Lịch hẹn đã xác nhận hôm nay (để thử check-in): bệnh nhân 1 -> BS nội, bệnh nhân 2 -> BS tim mạch
    // Mã lịch hẹn demo không chứa ngày và là UNIQUE: lịch demo của hôm trước (cùng bệnh nhân + khung giờ) làm seed sang ngày mới
    // vỡ "uq_appointments_code must be unique". Đổi mã các lịch demo cũ thành DEMO…_MMDD (giữ nguyên dữ liệu, chỉ nhường mã).
    await db.sequelize.query(
      "UPDATE appointments SET code = CONCAT(code, '_', DATE_FORMAT(work_date, '%m%d')) WHERE code LIKE 'DEMO%' AND code NOT LIKE '%\\_%' AND work_date < ?",
      { replacements: [today] }
    );
    const mkBooking = async (email, doc, timeType) => {
      const patientId = ids[email];
      const exists = await db.Appointment.findOne({ where: { bookedByUserId: patientId, workDate: today }, raw: true }); // đã có lịch hôm nay thì thôi (chạy lại không nhân đôi)
      if (exists) return;
      const link = await db.AccountPatient.findOne({ where: { userId: patientId, relationship: "SELF" }, raw: true });
      const profile = link ? { id: link.patientId } : null;
      await db.Appointment.create({
        code: `DEMO${String(patientId).padStart(4, "0")}${timeType}`.slice(0, 16), doctorId: doc.doctorId, workDate: today, timeType,
        bookedByUserId: patientId, patientId: profile ? profile.id : null, status: "CONFIRMED", source: "ONLINE", symptoms: "Demo",
      });
    };
    // Chọn khung giờ theo ca hiện tại (giờ Việt Nam) để check-in demo luôn rơi đúng ca, số thứ tự không lệch ca với bệnh nhân vãng lai
    const vnHour = Number(new Date().toLocaleString("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", hour12: false }));
    const demoSlot = vnHour < 12 ? "T2" : "T6"; // T2 = 09:00 (sáng), T6 = 14:00 (chiều)
    await mkBooking("benhnhan1@demo.local", SPECIALTIES[0], demoSlot);
    await mkBooking("benhnhan2@demo.local", SPECIALTIES[1], demoSlot);

    console.log(`✅ Seed demo xong (mật khẩu chung: ${PASSWORD})`);
    for (const a of out.accounts) console.log(`   ${a.email.padEnd(24)} ${a.role}${a.extra ? "  " + a.extra : ""}`);
  } catch (e) {
    console.error("❌ Seed demo lỗi:", e.message); if (e && e.errors) console.error(e.errors.map((x) => `${x.message} [${x.path}=${x.value}]`).join("; "));
    process.exitCode = 1;
  } finally {
    await db.sequelize.close();
  }
})();
