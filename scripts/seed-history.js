/**
 * DỮ LIỆU LỊCH SỬ MẪU: nhiều ngày khám đã hoàn tất để các màn thống kê, bản đồ nhiệt, doanh thu, lịch sử bệnh án
 * và lịch sử của bệnh nhân demo có số liệu để xem. Chạy trên CSDL đang trỏ ở .env (nhớ kiểm tra tên CSDL).
 *
 *   node scripts/seed-history.js                 # xem trước kế hoạch (không ghi gì)
 *   node scripts/seed-history.js --yes           # ghi thật (mặc định 21 ngày gần nhất, KHÔNG gồm hôm nay)
 *   node scripts/seed-history.js --yes --days=30 --per-shift=8 --seed=7
 *   node scripts/seed-history.js --purge --yes   # xoá đúng dữ liệu do script này tạo
 *
 * Tạo ra (theo từng ngày, từng bác sĩ có phòng; bỏ Chủ nhật, thứ Bảy ít hơn):
 *   lịch hẹn (mã HS…) + lượt khám + lần gọi + sự kiện hàng đợi + bệnh án + đơn thuốc + hoá đơn + thanh toán.
 *   ~86% hoàn thành, ~6% vắng mặt, ~8% huỷ; ~10% ưu tiên, ~1% khẩn cấp; ~40% vãng lai; một số ngày đông (hàng chờ dài).
 *   Bệnh nhân demo (benhnhan1/2@demo.local, nếu có) được gắn vài lượt khám cũ để màn "lịch sử khám" của họ có dữ liệu.
 *
 * AN TOÀN / TRUNG THỰC:
 *   - Đây là DỮ LIỆU TỔNG HỢP (sinh ngẫu nhiên có tham số). KHÔNG đưa số đo từ nó vào báo cáo như số liệu thực,
 *     đặc biệt thời lượng khám / thời gian chờ dùng để huấn luyện hay đánh giá ML.
 *   - KHÔNG tạo ai_predictions (không bịa độ chính xác của mô hình).
 *   - Chỉ THÊM; chạy lần hai khi đã có dữ liệu mẫu sẽ bị từ chối (dùng --purge trước). Ghi trong MỘT giao dịch (lỗi thì không ghi gì).
 *   - Không đụng hôm nay (hàng đợi sống). Đánh dấu để xoá: lịch hẹn mã HS…, tài khoản hist.NN@seed.local, bệnh nhân địa chỉ
 *     "[seed-history]". --purge không xoá khung giờ (appointment_slots) đã tạo thêm (vô hại).
 */
require("dotenv").config({ quiet: true });
const bcrypt = require("bcryptjs");
const db = require("../src/models");
const { todayDate } = require("../src/utils/dateKey");

const arg = (name, def) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? Number(a.split("=")[1]) : def;
};
const YES = process.argv.includes("--yes");
const PURGE = process.argv.includes("--purge");
const DAYS = Math.max(1, Math.min(120, arg("days", 21)));
const PER_SHIFT = Math.max(2, Math.min(30, arg("per-shift", 7))); // số lượt trung bình / bác sĩ / ca (sáng hoặc chiều) ngày thường
const SEED = arg("seed", 42);
const MARK = "[seed-history]";

// ---------- ngẫu nhiên có hạt giống (kết quả lặp lại được) ----------
let _s = SEED >>> 0;
const rnd = () => { _s = (_s + 0x6d2b79f5) >>> 0; let t = _s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const between = (lo, hi) => lo + rnd() * (hi - lo);
const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
const chance = (p) => rnd() < p;
const pickW = (pairs) => { let x = rnd() * pairs.reduce((s, [, w]) => s + w, 0); for (const [v, w] of pairs) { if ((x -= w) < 0) return v; } return pairs[0][0]; };

// ---------- thời gian (giờ Việt Nam, UTC+7) ----------
const vnDate = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
const at = (dateStr, minutes) => new Date(new Date(`${dateStr}T00:00:00+07:00`).getTime() + minutes * 60000);
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(Math.round(m % 60)).padStart(2, "0")}`;
const dow = (dateStr) => new Date(`${dateStr}T12:00:00+07:00`).getUTCDay(); // 0 = Chủ nhật

// ---------- từ điển nội dung ----------
const LAST = ["Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Huỳnh", "Phan", "Vũ", "Võ", "Đặng", "Bùi", "Đỗ", "Hồ", "Ngô", "Dương"];
const MID_M = ["Văn", "Minh", "Quốc", "Đức", "Hữu", "Thanh"];
const MID_F = ["Thị", "Ngọc", "Thu", "Mỹ", "Bích", "Hồng"];
const FIRST_M = ["An", "Bình", "Cường", "Dũng", "Hải", "Hùng", "Khoa", "Long", "Nam", "Phúc", "Quân", "Sơn", "Tài", "Việt"];
const FIRST_F = ["Anh", "Chi", "Dung", "Hà", "Hạnh", "Hoa", "Lan", "Linh", "Mai", "Ngân", "Phương", "Thảo", "Trang", "Yến"];
const DIAG = [
  ["Viêm họng cấp", "Nghỉ ngơi, uống nhiều nước ấm, tái khám nếu sốt quá 3 ngày."],
  ["Viêm dạ dày", "Ăn đúng giờ, tránh đồ cay chua, hạn chế rượu bia."],
  ["Tăng huyết áp độ 1", "Giảm muối, theo dõi huyết áp tại nhà, tái khám sau 2 tuần."],
  ["Đau cơ xương khớp", "Tránh mang vác nặng, chườm ấm, tập vận động nhẹ."],
  ["Cảm cúm", "Nghỉ ngơi, giữ ấm, uống đủ nước."],
  ["Rối loạn tiêu hoá", "Ăn chín uống sôi, bù nước, theo dõi số lần đi ngoài."],
  ["Viêm mũi dị ứng", "Tránh tiếp xúc tác nhân dị ứng, vệ sinh mũi hằng ngày."],
  ["Khám sức khoẻ định kỳ", "Duy trì lối sống lành mạnh, tái khám sau 6 tháng."],
];
const DRUGS = [["Paracetamol 500mg", 1500], ["Amoxicillin 500mg", 3500], ["Omeprazole 20mg", 4000], ["Vitamin C 1000mg", 2500], ["Cetirizine 10mg", 2000], ["Ibuprofen 400mg", 2800], ["Oresol", 3000], ["Loratadin 10mg", 1800], ["Metformin 500mg", 1200], ["Natri clorid 0,9% nhỏ mũi", 8000]];
const DOSAGE = ["Ngày 2 lần, sau ăn", "Ngày 3 lần, sau ăn", "Ngày 1 lần, buổi sáng", "Khi sốt trên 38,5°C, cách nhau 6 giờ"];

const dobFor = () => {
  const band = pickW([["child", 3], ["adult", 4], ["old", 3]]);
  const age = band === "child" ? between(1, 12) : band === "adult" ? between(18, 59) : between(60, 90);
  return { dob: vnDate(-Math.round(age * 365.25)), age };
};

const countOf = async (sql, rep) => Number(Object.values((await db.sequelize.query(sql, { replacements: rep, type: db.Sequelize.QueryTypes.SELECT }))[0])[0]);
const rowsOf = (sql, rep, t) => db.sequelize.query(sql, { replacements: rep, type: db.Sequelize.QueryTypes.SELECT, transaction: t });
const run = (sql, rep, t) => db.sequelize.query(sql, { replacements: rep, transaction: t });
const insert = async (sql, rep, t) => { const [id] = await db.sequelize.query(sql, { replacements: rep, transaction: t }); return Number(id); };

/* ============================== XOÁ ============================== */
const purge = async () => {
  const sel = {
    appts: "SELECT id FROM appointments WHERE code LIKE 'HS%'",
    pats: `SELECT id FROM patients WHERE address = '${MARK}'`,
  };
  const visitWhere = `(appointment_id IN (${sel.appts}) OR patient_id IN (${sel.pats}))`;
  const n = {
    visits: await countOf(`SELECT COUNT(*) FROM visits WHERE ${visitWhere}`),
    appts: await countOf(`SELECT COUNT(*) FROM appointments WHERE code LIKE 'HS%'`),
    pats: await countOf(`SELECT COUNT(*) FROM patients WHERE address = '${MARK}'`),
    users: await countOf("SELECT COUNT(*) FROM users WHERE email LIKE 'hist.%@seed.local'"),
  };
  console.log(`Sẽ xoá: ${n.visits} lượt khám, ${n.appts} lịch hẹn, ${n.pats} bệnh nhân, ${n.users} tài khoản mẫu (và hoá đơn, bệnh án, thanh toán, sự kiện của chúng).`);
  if (!YES) { console.log("(Xem trước. Thêm --yes để xoá thật.)"); return; }
  await db.sequelize.transaction(async (t) => {
    const v = `SELECT id FROM visits WHERE ${visitWhere}`;
    const inv = `SELECT id FROM invoices WHERE visit_id IN (${v})`;
    const enc = `SELECT id FROM encounters WHERE visit_id IN (${v})`;
    await run(`DELETE FROM payments WHERE invoice_id IN (${inv})`, {}, t);
    await run(`DELETE FROM invoice_items WHERE invoice_id IN (${inv})`, {}, t);
    await run(`DELETE FROM invoices WHERE visit_id IN (${v})`, {}, t);
    await run(`DELETE FROM prescription_items WHERE encounter_id IN (${enc})`, {}, t);
    await run(`DELETE FROM encounters WHERE visit_id IN (${v})`, {}, t);
    await run(`DELETE FROM ai_predictions WHERE visit_id IN (${v})`, {}, t);
    await run(`DELETE FROM queue_events WHERE visit_id IN (${v})`, {}, t);
    await run(`DELETE FROM visit_calls WHERE visit_id IN (${v})`, {}, t);
    await run(`DELETE FROM visits WHERE ${visitWhere}`, {}, t);
    await run(`DELETE FROM appointments WHERE code LIKE 'HS%'`, {}, t);
    await run(`DELETE FROM account_patients WHERE patient_id IN (${sel.pats})`, {}, t);
    await run(`DELETE FROM patients WHERE address = '${MARK}'`, {}, t);
    await run("DELETE FROM users WHERE email LIKE 'hist.%@seed.local'", {}, t);
    // bộ đếm số thứ tự của các ngày không còn lượt khám nào
    await run(`DELETE c FROM queue_counters c WHERE c.visit_date < ? AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.room_id = c.room_id AND v.visit_date = c.visit_date AND v.shift = c.shift)`, [todayDate()], t);
  });
  console.log("✅ Đã xoá dữ liệu lịch sử mẫu.");
};

/* ============================== TẠO ============================== */
const main = async () => {
  console.log(`CSDL: ${process.env.DB_DATABASE_NAME} @ ${process.env.DB_HOST}:${process.env.DB_PORT}`);
  if (PURGE) return purge();

  if ((await countOf("SELECT COUNT(*) FROM appointments WHERE code LIKE 'HS%'")) > 0) {
    throw new Error("Đã có dữ liệu lịch sử mẫu (lịch hẹn HS…). Chạy `--purge --yes` trước nếu muốn tạo lại.");
  }
  const today = todayDate();
  const timeSlots = await rowsOf("SELECT code, start_time AS s, end_time AS e, shift FROM time_slots ORDER BY code");
  if (!timeSlots.length) throw new Error("Chưa có khung giờ (time_slots). Chạy `npm run db:seed` trước.");
  const slotMin = timeSlots.map((x) => ({ code: x.code, shift: x.shift, s: Number(x.s.slice(0, 2)) * 60 + Number(x.s.slice(3, 5)), e: Number(x.e.slice(0, 2)) * 60 + Number(x.e.slice(3, 5)) }));

  const doctors = await rowsOf(`SELECT d.doctor_id AS id, d.specialty_id AS sp, COALESCE(c.numeric_value, 200000) AS fee,
      (SELECT r.id FROM rooms r WHERE r.is_active = 1 ORDER BY (r.specialty_id = d.specialty_id) DESC, r.id LIMIT 1) AS room
    FROM doctor_profiles d LEFT JOIN reference_codes c ON c.code = d.price_code`);
  const rooms = new Map((await rowsOf("SELECT id, code FROM rooms")).map((r) => [Number(r.id), r.code]));
  const usable = doctors.filter((d) => d.room);
  if (!usable.length) throw new Error("Không có bác sĩ nào có phòng. Chạy `node scripts/seed-rooms.js --yes` trước.");
  const priorityCodes = { PRIORITY: (await rowsOf("SELECT code, auto_by_age AS a FROM priority_reasons WHERE kind = 'PRIORITY'")), EMERGENCY: (await rowsOf("SELECT code FROM priority_reasons WHERE kind = 'EMERGENCY'")) };
  const staff = Object.fromEntries((await rowsOf("SELECT id, email FROM users WHERE email IN ('letan@demo.local','yta@demo.local','thungan@demo.local')")).map((u) => [u.email.split("@")[0], Number(u.id)]));
  const demoSelf = await rowsOf(`SELECT a.user_id AS uid, a.patient_id AS pid, u.email FROM account_patients a JOIN users u ON u.id = a.user_id
      WHERE a.relationship = 'SELF' AND u.email IN ('benhnhan1@demo.local','benhnhan2@demo.local')`);
  const existingSeq = new Map((await rowsOf(`SELECT room_id, visit_date, shift, MAX(seq) m FROM visits WHERE visit_date < ? GROUP BY room_id, visit_date, shift`, [today]))
    .map((r) => [`${r.room_id}|${String(r.visit_date.toISOString ? r.visit_date.toISOString().slice(0, 10) : r.visit_date).slice(0, 10)}|${r.shift}`, Number(r.m)]));

  // ---- danh sách ngày khám ----
  const dates = [];
  for (let k = 1; k <= DAYS; k++) { const d = vnDate(-k); if (dow(d) !== 0) dates.push(d); }

  // ---- bệnh nhân + tài khoản mẫu ----
  const poolSize = Math.max(30, Math.round((dates.length * usable.length * PER_SHIFT * 2) / 3.5));
  const patients = []; // { id?, name, dob, gender, age, userId?, fixed? }
  for (let i = 0; i < poolSize; i++) {
    const g = chance(0.5) ? "M" : "F";
    const { dob, age } = dobFor();
    patients.push({ name: `${pick(LAST)} ${pick(g === "M" ? MID_M : MID_F)} ${pick(g === "M" ? FIRST_M : FIRST_F)}`, dob, gender: g, age, phone: `09${Math.floor(10000000 + rnd() * 89999999)}` });
  }
  const bookers = Array.from({ length: 15 }, (_, i) => ({ i: i + 1 }));

  // ---- lập kế hoạch từng lượt (chưa ghi) ----
  const plans = [];
  let apptNo = 0;
  const usedBooking = new Set();
  for (const date of dates) {
    const dayFactor = dow(date) === 6 ? 0.5 : 1;
    const busyDay = chance(0.25) ? 1.8 : 1;
    for (const d of usable) {
      const durMean = 9 + (Number(d.id) % 5) * 3; // mỗi bác sĩ một nhịp khám riêng (9–21 phút)
      for (const shift of ["MORNING", "AFTERNOON"]) {
        const n = Math.max(0, Math.round(PER_SHIFT * dayFactor * busyDay * (0.7 + rnd() * 0.6)));
        const [lo, hi] = shift === "MORNING" ? [460, 690] : [770, 990];
        const arrivals = Array.from({ length: n }, () => Math.round(between(lo, hi))).sort((a, b) => a - b);
        let freeAt = 0; // phút trong ngày bác sĩ rảnh
        for (const arr of arrivals) {
          const isAppt = chance(0.6);
          const fate = pickW([["COMPLETED", 86], ["NO_SHOW", 6], ["CANCELLED", 8]]);
          const useDemo = isAppt && demoSelf.length && chance(0.06);
          const pat = useDemo ? { ...pick(demoSelf), fixed: true } : pick(patients);
          const priority = !useDemo && chance(0.11) ? (chance(0.1) ? "EMERGENCY" : "PRIORITY") : "NORMAL";
          let reason = null;
          if (priority === "EMERGENCY") reason = priorityCodes.EMERGENCY[0] && priorityCodes.EMERGENCY[0].code;
          else if (priority === "PRIORITY") {
            const byAge = pat.age >= 60 ? "ELDERLY" : pat.age <= 6 ? "CHILD" : null;
            reason = byAge || pick(priorityCodes.PRIORITY.filter((p) => !Number(p.a))).code;
          }
          const plan = { date, shift, doc: d, pat, isAppt, fate, priority, reason, arrive: arr };
          // khung hẹn (chỉ lịch hẹn): theo giờ đến
          if (isAppt) {
            const sched = arr + Math.round(between(5, 25)); // đến sớm 5–25 phút so với giờ hẹn
            const s = slotMin.find((x) => sched >= x.s && sched < x.e) || slotMin.filter((x) => x.shift === shift).sort((a, b) => Math.abs(a.s - sched) - Math.abs(b.s - sched))[0];
            plan.slot = s.code;
            plan.checkIn = chance(0.12) ? s.s + Math.round(between(3, 20)) : Math.max(lo - 20, s.s - Math.round(between(0, 25))); // 12% đến trễ
          } else plan.checkIn = arr;
          if (fate === "CANCELLED" && isAppt) { plan.noVisit = true; plans.push(plan); continue; }
          if (fate === "COMPLETED") {
            const dur = Math.max(4, Math.round(durMean * Math.exp(0.35 * gauss() - 0.06)));
            const start = Math.max(plan.checkIn + 2, freeAt + 1);
            plan.called = Math.max(plan.checkIn + 1, start - Math.round(between(0.5, 3)));
            plan.start = start; plan.finish = start + dur; plan.callCount = chance(0.12) ? 2 : 1;
            freeAt = plan.finish;
          } else if (fate === "NO_SHOW") {
            plan.called = Math.max(plan.checkIn + 10, freeAt); plan.callCount = 2;
          } else { plan.called = null; plan.callCount = 0; } // vãng lai huỷ khi chờ
          plans.push(plan);
        }
      }
    }
  }

  // ---- gán số thứ tự theo (phòng, ngày, ca) ----
  const groups = new Map();
  for (const p of plans.filter((x) => !x.noVisit)) {
    const key = `${p.doc.room}|${p.date}|${p.shift}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  for (const [key, list] of groups) {
    list.sort((a, b) => a.checkIn - b.checkIn);
    let seq = existingSeq.get(key) || 0;
    for (const p of list) { seq += 1; p.seq = seq; p.display = `${rooms.get(Number(p.doc.room))}-${String(seq).padStart(3, "0")}`; }
    groups.set(key, { list, last: seq });
  }

  const stat = (st) => plans.filter((p) => !p.noVisit && p.fate === st).length;
  const waits = plans.filter((p) => p.fate === "COMPLETED").map((p) => p.start - p.checkIn);
  const durs = plans.filter((p) => p.fate === "COMPLETED").map((p) => p.finish - p.start);
  const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
  console.log(`Kế hoạch: ${dates.length} ngày (${dates[dates.length - 1]} → ${dates[0]}), ${usable.length} bác sĩ, ${plans.length} lượt (${plans.filter((p) => p.isAppt).length} theo lịch hẹn, ${plans.filter((p) => !p.isAppt).length} vãng lai).`);
  console.log(`  hoàn thành ${stat("COMPLETED")} · vắng mặt ${stat("NO_SHOW")} · huỷ ${plans.length - stat("COMPLETED") - stat("NO_SHOW")} · chờ trung bình ${avg(waits)} phút · khám trung bình ${avg(durs)} phút`);
  console.log(`  bệnh nhân mẫu ${patients.length}, tài khoản đặt lịch mẫu ${bookers.length}${demoSelf.length ? `, gắn vào ${demoSelf.length} bệnh nhân demo` : ""}`);
  if (!YES) { console.log("(Xem trước. Thêm --yes để ghi thật; --purge --yes để xoá sau này.)"); return; }

  /* ---- ghi trong một giao dịch ---- */
  const pwd = bcrypt.hashSync(`Seed${Math.floor(rnd() * 1e9)}!`, 8);
  await db.sequelize.transaction(async (t) => {
    const userIds = [];
    for (const b of bookers) {
      const u = await db.User.create({ email: `hist.${String(b.i).padStart(2, "0")}@seed.local`, password: pwd, firstName: "Mẫu", lastName: `Lịch sử ${b.i}`, roleId: "R3", isActive: true, tokenVersion: 0, phoneNumber: "0900000000", address: MARK }, { transaction: t });
      userIds.push(Number(u.id));
    }
    for (const p of patients) {
      const row = await db.Patient.create({ fullName: p.name, dateOfBirth: p.dob, gender: p.gender, phoneNumber: p.phone, address: MARK }, { transaction: t });
      p.id = Number(row.id);
      p.userId = pick(userIds);
      await run("INSERT IGNORE INTO account_patients (user_id, patient_id, relationship) VALUES (?, ?, 'OTHER')", [p.userId, p.id], t);
    }

    const now = Date.now();
    for (const p of plans) {
      const pid = p.pat.fixed ? Number(p.pat.pid) : p.pat.id;
      let booker = p.pat.fixed ? Number(p.pat.uid) : p.pat.userId;
      const roomId = Number(p.doc.room);
      let apptId = null;
      if (p.isAppt) {
        // mỗi (tài khoản, ngày, khung giờ) chỉ một lịch còn hiệu lực: nếu trùng thì đổi người đặt
        const holds = p.fate !== "CANCELLED";
        let bk = booker;
        if (holds) { for (let tries = 0; usedBooking.has(`${bk}|${p.date}|${p.slot}`) && tries < 30; tries++) bk = pick(userIds); usedBooking.add(`${bk}|${p.date}|${p.slot}`); }
        await run("INSERT IGNORE INTO appointment_slots (doctor_id, work_date, time_code, capacity, room_id) VALUES (?, ?, ?, 10, ?)", [p.doc.id, p.date, p.slot, roomId], t);
        const status = p.fate === "COMPLETED" ? "FULFILLED" : p.fate === "NO_SHOW" ? "NO_SHOW" : "CANCELLED";
        apptNo += 1;
        const code = `HS${p.date.slice(2).replace(/-/g, "")}${String(apptNo).padStart(6, "0")}`.slice(0, 16);
        const created = at(p.date, Math.max(0, p.checkIn - 1440 * Math.round(between(1, 5))));
        apptId = await insert(`INSERT INTO appointments (code, doctor_id, work_date, time_code, booked_by_user_id, patient_id, status, source, symptoms, confirmed_at, cancelled_at, cancel_reason, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'ONLINE', ?, ?, ?, ?, ?, ?)`,
        [code, p.doc.id, p.date, p.slot, bk, pid, status, "Khám theo hẹn", created, status === "CANCELLED" ? at(p.date, 0) : null, status === "CANCELLED" ? "Bệnh nhân huỷ" : null, created, at(p.date, p.finish || p.checkIn)], t);
        if (!p.pat.fixed) booker = bk;
      }
      if (p.noVisit) continue;

      const checkIn = at(p.date, p.checkIn);
      const status = p.fate;
      const triaged = p.priority === "EMERGENCY";
      const visitId = await insert(`INSERT INTO visits (appointment_id, room_id, doctor_id, patient_id, visit_date, shift, seq, display_no, source, priority, priority_reason_code,
          triaged_by, triaged_at, triage_note, status, check_in_at, checked_in_by, called_at, call_count, started_at, finished_at, postponed_count, sort_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      [apptId, roomId, p.doc.id, pid, p.date, p.shift, p.seq, p.display, p.isAppt ? "APPOINTMENT" : "WALK_IN", p.priority, p.reason,
        triaged ? staff.yta || null : null, triaged ? checkIn : null, triaged ? "Mẫu lịch sử: nâng khẩn cấp" : null, status, checkIn, staff.letan || null,
        p.called != null ? at(p.date, p.called) : null, p.callCount, p.start != null ? at(p.date, p.start) : null, p.finish != null ? at(p.date, p.finish) : null,
        checkIn, checkIn, at(p.date, p.finish || p.called || p.checkIn)], t);

      // sự kiện hàng đợi + các lần gọi
      const ev = async (type, minute, actor, payload) => run("INSERT INTO queue_events (visit_id, event_type, actor_user_id, payload, created_at) VALUES (?, ?, ?, ?, ?)", [visitId, type, actor, payload ? JSON.stringify(payload) : null, at(p.date, minute)], t);
      await ev(p.isAppt ? "CHECK_IN" : "WALK_IN", p.checkIn, staff.letan || null, { displayNo: p.display, seed: true });
      for (let c = 0; c < p.callCount; c++) {
        const cm = p.called != null ? p.called - (p.callCount - 1 - c) * 2 : p.checkIn;
        await run("INSERT INTO visit_calls (visit_id, called_at, called_by, channel) VALUES (?, ?, ?, 'DOCTOR')", [visitId, at(p.date, cm), p.doc.id], t);
        await ev("CALL", cm, p.doc.id, { n: c + 1, seed: true });
      }
      if (status === "NO_SHOW") { await ev("NO_SHOW", p.called + 5, p.doc.id, { final: true, seed: true }); continue; }
      if (status === "CANCELLED") { await ev("CANCEL", p.checkIn + 15, staff.letan || null, { seed: true }); continue; }
      await ev("START", p.start, p.doc.id, { seed: true });
      await ev("FINISH", p.finish, p.doc.id, { seed: true });

      // bệnh án + đơn thuốc
      const [diag, advice] = pick(DIAG);
      const finishAt = at(p.date, p.finish);
      const encId = await insert(`INSERT INTO encounters (visit_id, doctor_id, diagnosis, clinical_exam, conclusion, advice, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [visitId, p.doc.id, diag, "Thể trạng tốt, các chỉ số sinh tồn ổn định.", diag, advice, finishAt, finishAt], t);
      const meds = chance(0.7) ? Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(DRUGS)).filter((m, i, a) => a.findIndex((x) => x[0] === m[0]) === i) : [];
      const lines = meds.map(([name, price]) => ({ name, price, qty: 5 + Math.floor(rnd() * 20) }));
      let order = 0;
      for (const l of lines) await run("INSERT INTO prescription_items (encounter_id, name, quantity, unit_price, dosage, sort_order) VALUES (?, ?, ?, ?, ?, ?)", [encId, l.name, l.qty, l.price, pick(DOSAGE), order++], t);

      // hoá đơn + thanh toán (ngày gần đây có nhiều hoá đơn chưa thu hơn)
      const examFee = Number(p.doc.fee);
      const total = examFee + lines.reduce((s, l) => s + l.price * l.qty, 0);
      const ageDays = (Date.parse(`${today}T00:00:00+07:00`) - Date.parse(`${p.date}T00:00:00+07:00`)) / 86400000;
      const paid = chance(ageDays <= 2 ? 0.7 : 0.93);
      const invId = await insert("INSERT INTO invoices (visit_id, status, total, issued_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [visitId, paid ? "PAID" : "UNPAID", total, finishAt, finishAt, finishAt], t);
      await run("INSERT INTO invoice_items (invoice_id, kind, description, quantity, unit_price) VALUES (?, 'EXAM', 'Khám bệnh', 1, ?)", [invId, examFee], t);
      for (const l of lines) await run("INSERT INTO invoice_items (invoice_id, kind, description, quantity, unit_price) VALUES (?, 'MEDICINE', ?, ?, ?)", [invId, l.name, l.qty, l.price], t);
      if (paid) {
        const paidAtMs = Math.min(now - 60000, at(p.date, p.finish + Math.round(between(3, 25))).getTime());
        const method = pickW([["CASH", 55], ["TRANSFER", 25], ["TRANSFER_QR", 15], ["CARD", 5]]);
        await run("INSERT INTO payments (invoice_id, method, amount, paid_at, cashier_name, cashier_id, gateway_ref, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [invId, method, total, new Date(paidAtMs), "Thu ngân (mẫu)", staff.thungan || null, method === "CASH" ? null : `HISTSEED-${visitId}`, "Dữ liệu mẫu lịch sử"], t);
      }
    }
    // bộ đếm số thứ tự = số lớn nhất từng cấp
    for (const [key, g] of groups) {
      const [room, date, shift] = key.split("|");
      await run("INSERT INTO queue_counters (room_id, visit_date, shift, last_seq) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE last_seq = GREATEST(last_seq, VALUES(last_seq))", [room, date, shift, g.last], t);
    }
  });
  console.log(`✅ Đã ghi ${plans.length} lượt mẫu. Xoá sau này: node scripts/seed-history.js --purge --yes`);
};

main()
  .catch((e) => { console.error("❌", e.message); process.exitCode = 1; })
  .finally(() => db.sequelize.close());
