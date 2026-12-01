/**
 * DỰNG DỮ LIỆU MẪU "ĐỦ MỌI TRƯỜNG HỢP" cho schema HIỆN TẠI (v2), dùng để DIỄN TẬP di chuyển dữ liệu của từng pha v3.
 * Dữ liệu demo gốc quá nghèo (không có lịch hẹn đã khám, bệnh án, đơn thuốc, người vãng lai trùng…) nên không đủ để thử migration.
 *
 *   # 1) khôi phục bản sao lưu vào CSDL thử (tên phải kết thúc bằng _fixture)
 *   node scripts/db-backup.js && node scripts/db-backup.js --restore <file.sql> --into clinic_queue_fixture
 *   # 2) dựng dữ liệu mẫu vào CSDL thử đó
 *   DB_HOST=127.0.0.1 DB_PORT=3307 DB_USERNAME=clinic DB_PASSWORD=demo_clinic_pw DB_DATABASE_NAME=clinic_queue_fixture DB_DIALECT=mysql node scripts/legacy-fixture.js
 *
 * An toàn: từ chối chạy nếu tên CSDL không kết thúc bằng `_fixture` (trừ khi --force); từ chối chạy lần hai (email fx-*).
 * Dữ liệu có các tình huống biên mà luồng cũ thật sự tạo ra (xem chú thích "BIÊN" bên dưới).
 * LƯU Ý: chỉ chạy được trên schema v2 (trước pha 1). Từ pha 1 trở đi hãy khôi phục dump đã dựng sẵn `../backups/fixture-v2.sql`
 * rồi cho chạy migration lên — đó chính là cách diễn tập di chuyển dữ liệu.
 */
require("dotenv").config({ quiet: true });
const bcrypt = require("bcryptjs");
const db = require("../src/models");

const DBNAME = process.env.DB_DATABASE_NAME || "";
if (!/_fixture$/.test(DBNAME) && !process.argv.includes("--force")) {
  console.error(`❌ Từ chối: CSDL "${DBNAME}" không kết thúc bằng _fixture (tránh ghi dữ liệu mẫu vào CSDL đang dùng).`);
  process.exit(1);
}

const q = async (sql, rep) => (await db.sequelize.query(sql, { replacements: rep }))[0];
const day = (offset) => new Date(Date.now() + offset * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
const at = (date, hhmm, plusMin = 0) => new Date(new Date(`${date}T${hhmm}:00+07:00`).getTime() + plusMin * 60000);
const hash = bcrypt.hashSync("Fixture@123", 4);

const SLOT_START = { T1: "08:00", T2: "09:00", T3: "10:00", T4: "11:00", T5: "13:00", T6: "14:00", T7: "15:00", T8: "16:00" };
const shiftOf = (tc) => (["T1", "T2", "T3", "T4"].includes(tc) ? "MORNING" : "AFTERNOON");

(async () => {
  const counters = { users: 0, profiles: 0, bookings: 0, tickets: 0, events: 0, records: 0, payments: 0, predictions: 0 };
  try {
    if ((await q("SELECT COUNT(*) n FROM users WHERE email LIKE 'fx-%'"))[0].n > 0) throw new Error("Đã có dữ liệu mẫu (email fx-*). Khôi phục lại CSDL thử rồi chạy lại.");

    const doctors = {};
    for (const n of [1, 2, 3]) {
      const u = (await q("SELECT id FROM users WHERE email = ?", [`bacsi${n}@demo.local`]))[0];
      if (!u) throw new Error("Thiếu tài khoản demo — chạy seed-demo trong CSDL thử trước.");
      const room = (await q("SELECT r.id, r.code FROM rooms r WHERE r.code = ?", [`P10${n}`]))[0];
      doctors[n] = { id: Number(u.id), roomId: Number(room.id), roomCode: room.code };
    }
    const cashier = Number((await q("SELECT id FROM users WHERE email = 'thungan@demo.local'"))[0].id);
    const reception = Number((await q("SELECT id FROM users WHERE email = 'letan@demo.local'"))[0].id);
    const model = (await q("SELECT id FROM ml_model_versions WHERE is_active = 1 ORDER BY id DESC LIMIT 1"))[0];

    /* ------------------------------ người dùng + hồ sơ ------------------------------ */
    const mkUser = async (key, first, last, withSelf = true, dob = "1990-01-01") => {
      const [u] = await db.User.findOrCreate({ where: { email: `fx-${key}@example.com` }, defaults: { password: hash, firstName: first, lastName: last, roleId: "R3", isActive: true, tokenVersion: 0, phoneNumber: "0900000000", gender: null }, raw: false });
      counters.users++;
      let selfId = null;
      if (withSelf) {
        const [ins] = await db.sequelize.query("INSERT INTO patient_profiles (owner_user_id, relationship, full_name, date_of_birth, phone_number, address, insurance_number, blood_type, allergies) VALUES (?,?,?,?,?,?,?,?,?)",
          { replacements: [u.id, "SELF", `${first} ${last}`, dob, "0900000000", "Đà Nẵng", key === "p1" ? "DN4010000001" : null, key === "p1" ? "O+" : null, key === "p1" ? "Penicillin" : null] });
        selfId = Number(ins); counters.profiles++;
      }
      return { id: Number(u.id), selfId };
    };
    const P = {
      p1: await mkUser("p1", "Nguyễn", "Văn Già", true, "1950-05-01"), // cao tuổi
      p2: await mkUser("p2", "Trần", "Thị Hai", true, "1985-03-12"),
      p3: await mkUser("p3", "Lê", "Văn Ba", true, "1992-11-30"),
      p4: await mkUser("p4", "Phạm", "Thị Tư", true, "1978-07-07"),
      p5: await mkUser("p5", "Hoàng", "Văn Năm", true, "2001-01-20"),
      p6: await mkUser("p6", "Đỗ", "Thị Sáu", false), // BIÊN: tài khoản KHÔNG có hồ sơ bệnh nhân (dữ liệu cũ)
    };
    const [childId] = await db.sequelize.query("INSERT INTO patient_profiles (owner_user_id, relationship, full_name, date_of_birth, phone_number) VALUES (?,?,?,?,?)", { replacements: [P.p1.id, "CHILD", "Nguyễn Bé Con", "2021-06-01", "0900000000"] }); // đặt hộ con nhỏ
    const child = { id: childId };
    counters.profiles++;

    /* ------------------------------ tiện ích tạo bản ghi ------------------------------ */
    const ensureSlot = async (docNo, date, tc) => {
      const d = doctors[docNo];
      const [s] = await db.Schedule.findOrCreate({ where: { doctorId: d.id, workDate: date, timeType: tc }, defaults: { maxNumber: 10, currentNumber: 0, status: "available", roomId: d.roomId }, raw: false });
      if (!s.roomId) await s.update({ roomId: d.roomId });
      return s;
    };
    let codeN = 0;
    const mkBooking = async ({ docNo, date, tc, patient, profileId, status, source = "ONLINE", holdExpiresAt = null, cancelReason = null, symptoms = "Khám tổng quát" }) => {
      await ensureSlot(docNo, date, tc);
      const holds = ["S1", "S2", "S3", "S5", "S6"].includes(status);
      const b = await db.Booking.create({
        code: `FX${String(++codeN).padStart(6, "0")}`, doctorId: doctors[docNo].id, workDate: date, timeType: tc, patientId: patient.id,
        patientProfileId: profileId === undefined ? patient.selfId : profileId, statusId: status, source, symptoms,
        holdExpiresAt, confirmedAt: status === "S1" ? null : at(date, SLOT_START[tc], -600), cancelledAt: status === "S4" ? at(date, SLOT_START[tc], -120) : null, cancelReason,
      });
      if (holds) await db.Schedule.increment({ currentNumber: 1 }, { where: { doctorId: doctors[docNo].id, workDate: date, timeType: tc } });
      counters.bookings++;
      return b;
    };
    const seqs = new Map();
    const nextSeq = async (roomId, date, shift) => {
      const k = `${roomId}|${date}|${shift}`;
      if (!seqs.has(k)) seqs.set(k, Number((await q("SELECT COALESCE(MAX(seq),0) m FROM queue_tickets WHERE room_id=? AND ticket_date=? AND shift=?", [roomId, date, shift]))[0].m));
      seqs.set(k, seqs.get(k) + 1);
      return seqs.get(k);
    };
    const mkTicket = async ({ docNo, date, tc, booking = null, profileId = null, walkIn = null, status = "DONE", priority = "NORMAL", calls = 1, postponed = 0, minutes = 12, reason = null }) => {
      const d = doctors[docNo];
      const shift = shiftOf(tc);
      const seq = await nextSeq(d.roomId, date, shift);
      const checkIn = at(date, SLOT_START[tc], -10);
      const called = at(date, SLOT_START[tc], 5);
      const started = at(date, SLOT_START[tc], 6);
      const finished = at(date, SLOT_START[tc], 6 + minutes);
      const t = await db.QueueTicket.create({
        bookingId: booking ? booking.id : null, roomId: d.roomId, doctorId: d.id, patientProfileId: profileId, ticketDate: date, shift, seq,
        displayNo: `${d.roomCode}-${String(seq).padStart(3, "0")}`, source: booking ? "BOOKED" : "WALK_IN", priority, status,
        checkInAt: checkIn, sortAt: checkIn, calledAt: ["DONE", "NO_SHOW", "CALLED", "IN_PROGRESS"].includes(status) ? called : null, callCount: calls, postponedCount: postponed,
        startedAt: status === "DONE" ? started : null, finishedAt: status === "DONE" ? finished : null,
        walkInName: walkIn ? walkIn.name : null, walkInPhone: walkIn ? walkIn.phone || null : null,
      });
      counters.tickets++;
      const ev = async (type, when, actor, payload) => { await db.QueueEvent.create({ ticketId: t.id, eventType: type, actorUserId: actor, payload: payload || null, createdAt: when }); counters.events++; };
      await ev(booking ? "CHECK_IN" : "WALK_IN", checkIn, reception, booking ? null : { assignedBy: "AUTO" });
      if (reason) await ev("EMERGENCY", at(date, SLOT_START[tc], -8), doctors[docNo].id, { reason });
      for (let i = 1; i <= calls; i++) await ev("CALL", at(date, SLOT_START[tc], 4 + i), doctors[docNo].id, { callCount: i });
      if (status === "DONE") { await ev("START", started, d.id); await ev("FINISH", finished, d.id, { durationMin: minutes }); }
      if (status === "NO_SHOW") await ev("NO_SHOW", at(date, SLOT_START[tc], 20), d.id, { final: true });
      if (status === "CANCELLED") await ev("CANCEL", at(date, SLOT_START[tc], -5), reception);
      if (status === "DONE") {
        await db.AiPrediction.create({ ticketId: t.id, modelVersionId: model ? model.id : null, predictedDurationMin: minutes + 2.5, predictedWaitMin: 8, actualDurationMin: minutes, actualWaitMin: 10, features: { hour: 9, queueLen: 3 } });
        counters.predictions++;
      }
      return t;
    };
    const mkRecord = async (booking, profileId, docNo, { prescription, note = "Khám ổn định" }) => {
      await db.MedicalRecord.create({
        bookingId: booking.id, patientId: booking.patientId, patientProfileId: profileId, doctorId: doctors[docNo].id,
        description: JSON.stringify({ diagnosis: "Viêm họng cấp", clinicalExam: "Họng đỏ", detailExam: "Không sốt", treatment: note, advice: "Uống đủ nước", prescription }),
        document: null,
      });
      counters.records++;
    };
    const med = (id, name, price, quantity) => ({ value: id, label: name, name, price, quantity, dosage: "2 viên/ngày", note: "Sau ăn", total: price * quantity });
    const mkPayment = async ({ booking = null, ticket = null, amount, paid, breakdown, method = "CASH", ref = null }) => {
      await db.Payment.create({
        bookingId: booking ? booking.id : null, queueTicketId: ticket ? ticket.id : null, cashier: paid ? "Thu Ngân Demo" : "Chờ thanh toán", amount, paymentMethod: method,
        paidAt: paid ? paid : null, gatewayRef: ref, description: JSON.stringify(breakdown),
      });
      counters.payments++;
    };

    const D1 = day(-1), D2 = day(-2), D3 = day(-3), D4 = day(-4), F1 = day(2);

    /* ------------------------------ lịch hẹn đã khám (hôm qua) ------------------------------ */
    // 1) Đủ bộ: cao tuổi, S5 đã thanh toán qua PayOS, có bệnh án + đơn 2 thuốc
    let b = await mkBooking({ docNo: 1, date: D1, tc: "T2", patient: P.p1, status: "S5" });
    let t = await mkTicket({ docNo: 1, date: D1, tc: "T2", booking: b, profileId: P.p1.selfId, priority: "ELDERLY", minutes: 18 });
    await mkRecord(b, P.p1.selfId, 1, { prescription: [med(1, "Paracetamol 500mg", 5000, 10), med(2, "Amoxicillin 500mg", 12000, 14)] });
    await mkPayment({ booking: b, amount: 300000 + 5000 * 10 + 12000 * 14, paid: at(D1, "10:00"), method: "TRANSFER", ref: "PAYOS-FX-0001", breakdown: { examinationFee: 300000, medicineFee: 218000, totalFee: 518000, medicinesCount: 2, note: "Thanh toán viện phí" } });
    // 2) S5 không kê thuốc (chỉ tiền khám)
    b = await mkBooking({ docNo: 1, date: D1, tc: "T3", patient: P.p2, status: "S5" });
    await mkTicket({ docNo: 1, date: D1, tc: "T3", booking: b, profileId: P.p2.selfId, minutes: 9 });
    await mkRecord(b, P.p2.selfId, 1, { prescription: [] });
    await mkPayment({ booking: b, amount: 300000, paid: at(D1, "10:30"), breakdown: { examinationFee: 300000, medicineFee: 0, totalFee: 300000, medicinesCount: 0 } });
    // 3) S6 đã gửi hoá đơn, CHƯA thanh toán
    b = await mkBooking({ docNo: 2, date: D1, tc: "T2", patient: P.p3, status: "S6" });
    await mkTicket({ docNo: 2, date: D1, tc: "T2", booking: b, profileId: P.p3.selfId, minutes: 25 });
    await mkRecord(b, P.p3.selfId, 2, { prescription: [med(3, "Atorvastatin 20mg", 9000, 30)] });
    await mkPayment({ booking: b, amount: 400000 + 270000, paid: null, breakdown: { examinationFee: 400000, medicineFee: 270000, totalFee: 670000, medicinesCount: 1 } });
    // 4) BIÊN: S3 đã khám nhưng KHÔNG có bệnh án (job gửi mail/lưu hồ sơ bị lỗi); có hoá đơn tạm chưa thu
    b = await mkBooking({ docNo: 1, date: D1, tc: "T5", patient: P.p4, status: "S3" });
    await mkTicket({ docNo: 1, date: D1, tc: "T5", booking: b, profileId: P.p4.selfId, minutes: 14 });
    await mkPayment({ booking: b, amount: 300000, paid: null, breakdown: { examinationFee: 300000, medicineFee: 0, totalFee: 300000, medicinesCount: 0 } });
    // 5) BIÊN: S3 không có cả bệnh án lẫn hoá đơn
    b = await mkBooking({ docNo: 3, date: D1, tc: "T3", patient: P.p5, status: "S3" });
    await mkTicket({ docNo: 3, date: D1, tc: "T3", booking: b, profileId: P.p5.selfId, minutes: 11 });
    // 6) BIÊN: S5 đã thanh toán nhưng KHÔNG có bệnh án
    b = await mkBooking({ docNo: 3, date: D2, tc: "T2", patient: P.p5, status: "S5" });
    await mkTicket({ docNo: 3, date: D2, tc: "T2", booking: b, profileId: P.p5.selfId, minutes: 10 });
    await mkPayment({ booking: b, amount: 250000, paid: at(D2, "09:40"), breakdown: { examinationFee: 250000, medicineFee: 0, totalFee: 250000, medicinesCount: 0 } });
    // 7) Đặt hộ con nhỏ (hồ sơ CHILD), S5, thuốc thiếu mã thuốc (BIÊN: phần tử đơn thuốc không có `value`)
    b = await mkBooking({ docNo: 3, date: D2, tc: "T3", patient: P.p1, profileId: Number(child.id), status: "S5" });
    await mkTicket({ docNo: 3, date: D2, tc: "T3", booking: b, profileId: Number(child.id), priority: "ELDERLY", minutes: 15 });
    await mkRecord(b, Number(child.id), 3, { prescription: [{ name: "Siro ho trẻ em", price: 45000, quantity: 1, dosage: "5ml x3", total: 45000 }] });
    await mkPayment({ booking: b, amount: 250000 + 45000, paid: at(D2, "10:15"), breakdown: { examinationFee: 250000, medicineFee: 45000, totalFee: 295000, medicinesCount: 1 } });
    // 8) BIÊN: tài khoản không có hồ sơ bệnh nhân (profile NULL)
    b = await mkBooking({ docNo: 1, date: D3, tc: "T2", patient: P.p6, profileId: null, status: "S5" });
    await mkTicket({ docNo: 1, date: D3, tc: "T2", booking: b, profileId: null, minutes: 13 });
    await mkRecord(b, null, 1, { prescription: [med(1, "Paracetamol 500mg", 5000, 6)] });
    await mkPayment({ booking: b, amount: 330000, paid: at(D3, "09:50"), breakdown: { examinationFee: 300000, medicineFee: 30000, totalFee: 330000, medicinesCount: 1 } });

    /* ------------------------------ lịch hẹn không khám / chưa khám ------------------------------ */
    await mkBooking({ docNo: 3, date: D1, tc: "T5", patient: P.p2, status: "S4", cancelReason: "Bệnh nhân huỷ" }); // đã huỷ, không có vé
    b = await mkBooking({ docNo: 1, date: D2, tc: "T6", patient: P.p6, profileId: null, status: "S4", cancelReason: "NO_SHOW" }); // vắng mặt 2 lần -> huỷ lịch
    await mkTicket({ docNo: 1, date: D2, tc: "T6", booking: b, status: "NO_SHOW", calls: 3, postponed: 1 });
    await mkBooking({ docNo: 2, date: F1, tc: "T2", patient: P.p4, status: "S2" }); // đã xác nhận, tương lai
    await mkBooking({ docNo: 2, date: F1, tc: "T3", patient: P.p3, status: "S1", holdExpiresAt: new Date(Date.now() + 3600e3) }); // giữ chỗ còn hạn
    await mkBooking({ docNo: 3, date: F1, tc: "T5", patient: P.p2, status: "S1", holdExpiresAt: new Date(Date.now() - 3600e3) }); // BIÊN: giữ chỗ quá hạn chưa bị quét

    /* ------------------------------ bệnh nhân vãng lai ------------------------------ */
    // BIÊN: cùng một người (tên + SĐT) khám hai lần ở hai ngày; cùng tên khác SĐT; không có SĐT
    const wA1 = await mkTicket({ docNo: 1, date: D2, tc: "T2", walkIn: { name: "Nguyễn Văn A", phone: "0911000111" }, minutes: 10 });
    await mkPayment({ ticket: wA1, amount: 200000, paid: at(D2, "09:30"), breakdown: { examinationFee: 200000, totalFee: 200000, walkIn: true, displayNo: wA1.displayNo } });
    await mkTicket({ docNo: 1, date: D3, tc: "T3", walkIn: { name: "Nguyễn Văn A", phone: "0911000111" }, minutes: 8 }); // chưa thu (khám xong, chưa có hoá đơn)
    await mkTicket({ docNo: 2, date: D3, tc: "T3", walkIn: { name: "Nguyễn Văn A", phone: "0933000333" }, minutes: 20 }); // trùng tên, khác SĐT
    await mkTicket({ docNo: 3, date: D3, tc: "T5", walkIn: { name: "Trần Thị B" }, priority: "ELDERLY", minutes: 16 }); // không SĐT
    const wE = await mkTicket({ docNo: 2, date: D4, tc: "T2", walkIn: { name: "Lê Văn Cấp Cứu", phone: "0944000444" }, priority: "EMERGENCY", reason: "Đau ngực cấp", minutes: 30 });
    await mkPayment({ ticket: wE, amount: 450000, paid: at(D4, "10:00"), method: "CARD", breakdown: { examinationFee: 450000, totalFee: 450000, walkIn: true, displayNo: wE.displayNo } });
    await mkTicket({ docNo: 1, date: D4, tc: "T5", walkIn: { name: "Võ Văn Bỏ Về", phone: "0955000555" }, status: "CANCELLED", calls: 0 });
    await mkTicket({ docNo: 3, date: D4, tc: "T6", walkIn: { name: "Mai Thị Dời Lượt", phone: "0966000666" }, postponed: 2, minutes: 12 });

    console.log("✅ Đã dựng dữ liệu mẫu:", JSON.stringify(counters));
  } catch (e) {
    console.error("❌ Dựng dữ liệu mẫu lỗi:", e.message);
    process.exitCode = 1;
  } finally {
    await db.sequelize.close();
  }
})();
