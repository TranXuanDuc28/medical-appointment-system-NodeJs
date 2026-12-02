/**
 * TẠO PHÒNG + LỊCH TRỰC cho CSDL đang trỏ ở .env (dùng khi CSDL có bác sĩ/chuyên khoa thật nhưng chưa có phòng).
 *
 *   node scripts/seed-rooms.js            # xem trước (không ghi gì)
 *   node scripts/seed-rooms.js --yes      # ghi thật
 *   DAYS=14 node scripts/seed-rooms.js --yes   # số ngày lịch trực từ hôm nay (mặc định 7)
 *
 * Chỉ THÊM, không xoá/sửa dòng cũ, chạy lại nhiều lần không nhân đôi:
 *  - mỗi chuyên khoa chưa có phòng nhận 1 phòng (mã P<id chuyên khoa>01, tầng 1);
 *  - mỗi bác sĩ có hồ sơ nhận slot trực (cả 8 khung giờ, sức chứa 10) cho DAYS ngày kể từ hôm nay, gắn phòng của chuyên khoa;
 *    slot đã có thì giữ nguyên, chỉ gắn phòng nếu slot chưa có phòng.
 * Hàng đợi cần cả hai: bác sĩ "đang trực" hôm nay VÀ có phòng.
 */
require("dotenv").config({ quiet: true });
const db = require("../src/models");

const YES = process.argv.includes("--yes");
const DAYS = Math.max(1, Math.min(60, Number(process.env.DAYS) || 7));
const dayStr = (offset) => new Date(Date.now() + offset * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });

(async () => {
  try {
    console.log(`CSDL: ${process.env.DB_DATABASE_NAME} @ ${process.env.DB_HOST}:${process.env.DB_PORT}${YES ? "" : "   (XEM TRƯỚC, thêm --yes để ghi)"}`);
    const specialties = await db.Specialty.findAll({ raw: true });
    const names = new Map((await db.Specialty_Translation.findAll({ where: { lang: "vi" }, raw: true })).map((t) => [Number(t.specialtyId), t.name]));
    const profiles = await db.DoctorProfile.findAll({ attributes: ["doctorId", "specialtyId"], raw: true });
    const timeSlots = (await db.TimeSlot.findAll({ attributes: ["code"], raw: true })).map((t) => t.code);
    if (!timeSlots.length) throw new Error("Chưa có khung giờ (time_slots). Chạy `npm run db:seed` trước.");

    const roomOf = new Map(); // specialtyId -> room
    let newRooms = 0;
    for (const sp of specialties) {
      let room = await db.Room.findOne({ where: { specialtyId: sp.id, isActive: true }, order: [["id", "ASC"]], raw: false });
      if (!room) {
        const code = `P${sp.id}01`;
        const label = names.get(Number(sp.id)) || `chuyên khoa ${sp.id}`;
        console.log(`  + phòng ${code} "Phòng khám ${label}"`);
        newRooms += 1;
        if (YES) room = await db.Room.create({ specialtyId: sp.id, code, name: `Phòng khám ${label}`, floor: "1", isActive: true });
      }
      if (room) roomOf.set(Number(sp.id), room);
    }

    let newSlots = 0;
    let linked = 0;
    for (const p of profiles) {
      const room = roomOf.get(Number(p.specialtyId));
      for (let d = 0; d < DAYS; d++) {
        for (const tc of timeSlots) {
          const where = { doctorId: p.doctorId, workDate: dayStr(d), timeType: tc };
          const found = await db.Schedule.findOne({ where, raw: false });
          if (!found) {
            newSlots += 1;
            if (YES) await db.Schedule.create({ ...where, maxNumber: 10, roomId: room ? room.id : null });
          } else if (!found.roomId && room) {
            linked += 1;
            if (YES) await found.update({ roomId: room.id });
          }
        }
      }
    }
    console.log(`${YES ? "Đã thêm" : "Sẽ thêm"}: ${newRooms} phòng, ${newSlots} slot lịch trực (${profiles.length} bác sĩ × ${DAYS} ngày); gắn phòng cho ${linked} slot đã có.`);
  } catch (e) {
    console.error("❌", e.message);
    process.exitCode = 1;
  } finally {
    await db.sequelize.close();
  }
})();
