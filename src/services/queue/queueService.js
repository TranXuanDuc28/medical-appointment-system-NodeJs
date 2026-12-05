/**
 * LÕI HÀNG ĐỢI.
 *
 * Nguyên tắc:
 *  - Mọi thao tác ghi chạy trong transaction READ COMMITTED, khoá dòng (SELECT ... FOR UPDATE) đúng chỗ cần:
 *      · khoá dòng PHÒNG khi cấp số thứ tự  => không bao giờ trùng số dù check-in song song
 *      · khoá dòng BÁC SĨ khi gọi/bắt đầu   => một bác sĩ không bao giờ có 2 bệnh nhân cùng lúc
 *      · khoá dòng VÉ khi đổi trạng thái    => không có 2 thao tác đè lên nhau
 *  - Mọi chuyển trạng thái ghi 1 dòng queue_events (audit + dữ liệu huấn luyện ML).
 *  - Sự kiện realtime chỉ phát SAU KHI COMMIT (queueBus), socket server lắng nghe.
 *  - Quy tắc nghiệp vụ thuần nằm ở queueRules.js (có test riêng).
 */
const logger = require("../../utils/logger");
const { Op, literal } = require("sequelize");
const db = require("../../models/index");
const { todayDate, msToDate } = require("../../utils/dateKey");
const { emitChanged } = require("../../utils/queueBus");
const { estimateForDoctor } = require("./queueEta");
const { projectWalkInWait, rankCandidates } = require("./queueBalance");
const queueAi = require("../ai/queueAi");
const aiPredictions = require("../ai/aiPredictions");
const billing = require("../billingService");
const encounterService = require("../encounterService");
const {
  STATUS, EVENT, ACTIVE_STATUSES, CONFIG, QueueError,
  canTransition, selfCheckInOpensAt, canSelfCheckInNow, computeSortAt, compareTickets, postponeSortAt, formatDisplayNo,
} = require("./queueRules");

const P = { CHECKIN: "queue:checkin", WALKIN: "queue:walkin:create", EMERGENCY: "queue:emergency", ANY_DOCTOR: "doctor-data:manage:any", ROOM: "room:manage", REBALANCE: "queue:rebalance" };

/* ------------------------------ tiện ích ------------------------------ */
const newTransaction = () =>
  db.sequelize.transaction({ isolationLevel: db.Sequelize.Transaction.ISOLATION_LEVELS.READ_COMMITTED });

const has = (actor, perm) => !!(actor && actor.permissions && actor.permissions.has(perm));
const forbid = (msg = "Bạn không có quyền thực hiện thao tác này") => new QueueError("FORBIDDEN", msg, 403);
const notFound = (msg = "Không tìm thấy") => new QueueError("NOT_FOUND", msg, 404);

/** Ca khám (sáng/chiều) theo giờ hiện tại, giờ Việt Nam. */
const currentShift = (now = new Date()) => {
  const hour = Number(now.toLocaleTimeString("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", hour12: false }).slice(0, 2));
  return hour < 12 ? "MORNING" : "AFTERNOON";
};

/** Thông tin khung giờ từ time_slots ({start,end,shift}). */
// Gọi trong transaction thì PHẢI truyền `t`: không có thì truy vấn xin thêm 1 connection trong khi transaction đang giữ 1 cái;
// nhiều yêu cầu đồng thời > kích thước pool sẽ chờ nhau đến hết hạn (deadlock cạn pool, phát hiện bằng scripts/load-queue.js).
// Cấu hình khung giờ (time_slots) gần như bất biến: nhớ 60 giây để mỗi lần check-in không phải đọc lại.
const SLOT_META_TTL_MS = 60 * 1000;
const slotMetaCache = new Map();
const slotMeta = async (timeCode, t) => {
  const hit = slotMetaCache.get(timeCode);
  if (hit && hit.expires > Date.now()) return hit.meta;
  const row = await db.TimeSlot.findOne({ where: { code: timeCode }, attributes: ["startTime", "endTime", "shift"], raw: true, transaction: t });
  if (!row || !row.startTime) throw new QueueError("BAD_SLOT", `Khung giờ ${timeCode} chưa có cấu hình giờ (time_slots)`, 500);
  const meta = { start: String(row.startTime).slice(0, 5), end: String(row.endTime).slice(0, 5), shift: row.shift };
  slotMetaCache.set(timeCode, { meta, expires: Date.now() + SLOT_META_TTL_MS });
  return meta;
};
const slotInfo = async (timeCode, workDate, t) => {
  const meta = await slotMeta(timeCode, t);
  return { shift: meta.shift || (Number(meta.start.slice(0, 2)) < 12 ? "MORNING" : "AFTERNOON"), slotStart: new Date(`${workDate}T${meta.start}:00+07:00`) };
};

/** Người cao tuổi (>= 65) hoặc trẻ nhỏ (<= 6) tự động được ưu tiên. */
const isPriorityAge = (dob, now = new Date()) => {
  if (!dob) return false;
  const age = (now.getTime() - new Date(`${String(dob).slice(0, 10)}T00:00:00+07:00`).getTime()) / (365.25 * 24 * 3600 * 1000);
  return age >= 65 || age <= 6;
};

/** Ngày sinh "YYYY-MM-DD" hợp lệ (không ở tương lai, không trước 1900); trả về chuỗi chuẩn hoá hoặc null. */
const parseDob = (v) => {
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00+07:00`);
  if (Number.isNaN(d.getTime()) || d.getTime() > Date.now() || Number(m[1]) < 1900) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
};

const VALID_GENDERS = new Set(["M", "F", "O"]);
const normalizeGender = (g) => {
  const v = String(g || "").trim().toUpperCase();
  return VALID_GENDERS.has(v) ? v : null;
};

/**
 * Bệnh nhân vãng lai: dùng lại người đã có nếu trùng (họ tên không phân biệt hoa/thường + số điện thoại);
 * không có SĐT thì không thể xác định trùng nên luôn tạo mới. Có ngày sinh/giới tính mới thì bổ sung vào hồ sơ cũ còn thiếu.
 */
const findOrCreatePatient = async ({ name, phone, dob, gender }, t) => {
  const fullName = String(name).trim();
  const phoneNumber = phone ? String(phone).trim() : null;
  const genderCode = normalizeGender(gender);
  if (phoneNumber) {
    const existing = await db.Patient.findOne({
      where: { phoneNumber, [Op.and]: [db.sequelize.where(db.sequelize.fn("LOWER", db.sequelize.col("full_name")), fullName.toLowerCase())] },
      order: [["id", "ASC"]], raw: false, transaction: t,
    });
    if (existing) {
      const patch = {};
      if (dob && !existing.dateOfBirth) patch.dateOfBirth = dob;
      if (genderCode && !existing.gender) patch.gender = genderCode;
      if (Object.keys(patch).length) await existing.update(patch, { transaction: t });
      return existing;
    }
  }
  return db.Patient.create({ fullName, phoneNumber, dateOfBirth: dob || null, gender: genderCode }, { transaction: t });
};

/** Tìm bệnh nhân đã có theo tên hoặc số điện thoại (lễ tân chọn lại khi bệnh nhân tái khám). Tối đa 10 kết quả. */
const searchPatients = async ({ q, actor }) => {
  if (!has(actor, P.WALKIN)) throw forbid();
  const term = String(q || "").trim();
  if (term.length < 2) return [];
  const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const rows = await db.Patient.findAll({
    where: { [Op.or]: [{ fullName: { [Op.like]: like } }, { phoneNumber: { [Op.like]: like } }] },
    attributes: ["id", "fullName", "dateOfBirth", "phoneNumber", "gender"], order: [["fullName", "ASC"], ["id", "ASC"]], limit: 10, raw: true,
  });
  const ids = rows.map((r) => Number(r.id));
  const visits = ids.length
    ? await db.Visit.findAll({
        where: { patientProfileId: { [Op.in]: ids } }, attributes: ["patientProfileId", [db.sequelize.fn("COUNT", db.sequelize.col("id")), "n"], [db.sequelize.fn("MAX", db.sequelize.col("visit_date")), "last"]],
        group: ["patientProfileId"], raw: true,
      })
    : [];
  const by = new Map(visits.map((v) => [Number(v.patientProfileId), v]));
  return rows.map((r) => ({
    id: Number(r.id), fullName: r.fullName, dateOfBirth: r.dateOfBirth, phoneNumber: r.phoneNumber, gender: r.gender || null,
    visitCount: by.get(Number(r.id)) ? Number(by.get(Number(r.id)).n) : 0, lastVisit: by.get(Number(r.id)) ? by.get(Number(r.id)).last : null,
  }));
};

/** Lý do ưu tiên tự động theo ngày sinh: ELDERLY (>=65) / CHILD (<=6) / null. */
const ageReasonOf = (dob, now = new Date()) => {
  if (!dob) return null;
  const age = (now.getTime() - new Date(`${String(dob).slice(0, 10)}T00:00:00+07:00`).getTime()) / (365.25 * 24 * 3600 * 1000);
  return age >= 65 ? "ELDERLY" : age <= 6 ? "CHILD" : null;
};

const lockRow = (model, where, t, opts = {}) => model.findOne({ where, transaction: t, lock: t.LOCK.UPDATE, raw: false, ...opts });

/** Phòng của bác sĩ: lịch làm việc (schedule.room_id) -> phòng cùng phòng khám + chuyên khoa -> phòng bất kỳ của phòng khám. */
const resolveRoom = async ({ doctorId, workDate, timeType }, t) => {
  const scheduleWhere = { doctorId, workDate, ...(timeType ? { timeType } : {}) };
  const schedules = await db.Schedule.findAll({ where: scheduleWhere, attributes: ["roomId"], raw: true, transaction: t });
  if (!schedules.length) throw new QueueError("NO_SCHEDULE", "Bác sĩ không có lịch làm việc trong ngày này", 409);
  const withRoom = schedules.find((s) => s.roomId);
  if (withRoom) {
    const room = await db.Room.findOne({ where: { id: withRoom.roomId, isActive: true }, raw: false, transaction: t });
    if (room) return room;
  }
  const profile = await db.DoctorProfile.findOne({ where: { doctorId }, attributes: ["specialtyId"], raw: true, transaction: t });
  if (profile) {
    const room =
      (await db.Room.findOne({ where: { specialtyId: profile.specialtyId, isActive: true }, order: [["id", "ASC"]], raw: false, transaction: t })) ||
      (await db.Room.findOne({ where: { isActive: true }, order: [["id", "ASC"]], raw: false, transaction: t }));
    if (room) return room;
  }
  throw new QueueError("NO_ROOM", "Bác sĩ chưa được gán phòng khám (tạo phòng và gán phòng trước)", 409);
};

const logEvent = (ticketId, eventType, actor, payload, t) =>
  db.QueueEvent.create({ ticketId, eventType, actorUserId: actor ? actor.id : null, payload: payload || null }, { transaction: t });

/**
 * Cấp số thứ tự kế tiếp của (phòng, ngày, ca) bằng MỘT câu UPDATE trên bảng bộ đếm: dòng bộ đếm bị khoá đến hết giao dịch nên
 * các yêu cầu đồng thời được xếp hàng và không bao giờ trùng số (thay cho khoá dòng phòng + MAX(seq)).
 */
const nextSeq = async (roomId, visitDate, shift, t) => {
  await db.sequelize.query(
    "INSERT INTO queue_counters (room_id, visit_date, shift, last_seq) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE last_seq = last_seq + 1",
    { replacements: [roomId, visitDate, shift], transaction: t }
  );
  const [[row]] = await db.sequelize.query("SELECT last_seq FROM queue_counters WHERE room_id = ? AND visit_date = ? AND shift = ?", { replacements: [roomId, visitDate, shift], transaction: t });
  return Number(row.last_seq);
};

/** Tạo vé mới: cấp số thứ tự từ bộ đếm của phòng/ngày/ca. Mọi vé phải gắn một bệnh nhân. */
const createTicket = async (data, actor, eventType, t) => {
  if (!data.patientProfileId) throw new QueueError("BAD_REQUEST", "Lượt khám phải gắn một bệnh nhân", 400);
  const room = await db.Room.findOne({ where: { id: data.roomId }, attributes: ["id", "code"], raw: true, transaction: t });
  if (!room) throw notFound("Không tìm thấy phòng");
  const seq = await nextSeq(room.id, data.ticketDate, data.shift, t);
  const ticket = await db.Visit.create(
    {
      bookingId: data.bookingId || null, roomId: room.id, doctorId: data.doctorId, patientProfileId: data.patientProfileId,
      ticketDate: data.ticketDate, shift: data.shift, seq, displayNo: formatDisplayNo(room.code, seq),
      source: data.source, priority: data.priority, priorityReasonCode: data.priorityReasonCode || null,
      triagedBy: data.triagedBy || null, triagedAt: data.triagedBy ? new Date() : null, triageNote: data.triageNote || null,
      status: STATUS.WAITING, checkInAt: data.checkInAt, checkedInBy: actor ? actor.id : null, callCount: 0,
      postponedCount: 0, sortAt: data.sortAt,
    },
    { transaction: t }
  );
  await logEvent(ticket.id, eventType, actor, { seq, displayNo: ticket.displayNo, priority: data.priority, reason: data.priorityReasonCode || null, sortAt: data.sortAt, ...(data.eventExtra || {}) }, t);
  return ticket;
};
const lockRoom = (roomId, t) => lockRow(db.Room, { id: roomId }, t);

const lockTicket = async (id, t) => {
  const ticket = await lockRow(db.Visit, { id }, t);
  if (!ticket) throw notFound("Không tìm thấy vé");
  return ticket;
};

/** Bác sĩ chỉ thao tác vé của mình (trừ người có quyền doctor-data:manage:any). */
const assertDoctorOf = (ticket, actor) => {
  if (!actor) throw forbid();
  if (has(actor, P.ANY_DOCTOR)) return;
  if (String(ticket.doctorId) !== String(actor.id)) throw forbid("Vé này thuộc bác sĩ khác");
};

/** Chủ vé (bệnh nhân đặt lịch) hoặc nhân viên có quyền check-in. */
const assertOwnerOrStaff = async (ticket, actor, t) => {
  if (has(actor, P.CHECKIN)) return;
  if (ticket.bookingId) {
    const booking = await db.Appointment.findOne({ where: { id: ticket.bookingId }, attributes: ["bookedByUserId"], raw: true, transaction: t });
    if (booking && String(booking.bookedByUserId) === String(actor.id)) return;
  }
  throw forbid();
};

const assertTransition = (event, ticket, hint) => {
  if (!canTransition(event, ticket.status)) {
    throw new QueueError("INVALID_TRANSITION", hint || `Không thể ${event} khi vé đang ở trạng thái ${ticket.status}`, 409);
  }
};

/** Mỗi bác sĩ chỉ xử lý 1 bệnh nhân một lúc: khoá dòng bác sĩ rồi kiểm tra. */
const lockDoctorAndAssertFree = async (ticket, t, { allowCalledSame = false } = {}) => {
  await lockRow(db.User, { id: ticket.doctorId }, t, { attributes: ["id"], paranoid: false });
  const busy = await db.Visit.findOne({
    where: {
      doctorId: ticket.doctorId, ticketDate: ticket.ticketDate, status: { [Op.in]: [STATUS.CALLED, STATUS.IN_PROGRESS] },
      id: { [Op.ne]: ticket.id },
    },
    raw: true, transaction: t,
  });
  if (busy) {
    throw new QueueError("DOCTOR_BUSY", busy.status === STATUS.CALLED
      ? `Đang gọi bệnh nhân ${busy.displayNo}, hãy bắt đầu khám hoặc đánh vắng mặt trước`
      : `Chưa hoàn thành ca đang khám (${busy.displayNo})`, 409);
  }
};

const waitingOrder = [[literal("(priority = 'EMERGENCY')"), "DESC"], ["sortAt", "ASC"], ["id", "ASC"]];

/**
 * Phiên bản dữ liệu hàng đợi theo (bác sĩ, ngày): tăng mỗi khi có thay đổi đã commit.
 * Dùng để chỉ gộp các lần tính ETA ĐANG CHẠY cùng phiên bản (xem etaForDoctor), không bao giờ dùng lại kết quả cũ.
 */
const etaVersions = new Map();
const etaInflight = new Map();
const etaKey = (doctorId, ticketDate) => `${Number(doctorId)}:${ticketDate}`;
const bumpEtaVersion = (doctorId, ticketDate) => {
  const k = etaKey(doctorId, ticketDate);
  etaVersions.set(k, (etaVersions.get(k) || 0) + 1);
};

/** Việc nền (ghi dự đoán AI...): chạy NỐI TIẾP từng việc, không tranh kết nối DB/CPU với các yêu cầu của người dùng khi bão check-in. */
let backgroundChain = Promise.resolve();
let activeRuns = 0; // số thao tác của người dùng đang chạy: việc nền nhường chỗ cho chúng (tối đa 5 giây mỗi lần)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yieldToForeground = async () => {
  for (let waited = 0; activeRuns > 0 && waited < 5000; waited += 50) await sleep(50);
};
const runInBackground = (label, fn) => {
  backgroundChain = backgroundChain.then(async () => { await yieldToForeground(); return fn(); }).catch((err) => logger.error(`[Queue] việc nền "${label}" lỗi:`, err.message));
};

const afterCommit = (ticket, event, extra = {}) => {
  bumpEtaVersion(ticket.doctorId, ticket.ticketDate); // gồm cả bác sĩ/phòng CŨ khi chuyển vé
  return emitChanged({
    event, ticketId: Number(ticket.id), roomId: Number(ticket.roomId), doctorId: Number(ticket.doctorId),
    ticketDate: ticket.ticketDate, shift: ticket.shift, status: ticket.status, ...extra,
  });
};

const patientUserIdOf = async (ticket) => {
  if (!ticket.bookingId) return null;
  const b = await db.Appointment.findOne({ where: { id: ticket.bookingId }, attributes: ["bookedByUserId"], raw: true });
  return b ? Number(b.bookedByUserId) : null;
};

/** Chạy thao tác trong transaction, commit rồi phát sự kiện + trả vé đã serialize (kèm ETA). */
const run = async (fn, opts) => {
  activeRuns++;
  try {
    return await runOnce(fn, opts);
  } finally {
    activeRuns--;
  }
};

const runOnce = async (fn, { event }) => {
  const t = await newTransaction();
  let ticket;
  let extra = {};
  try {
    const out = await fn(t);
    ticket = out.ticket;
    extra = out.extra || {};
    await t.commit();
  } catch (e) {
    try { await t.rollback(); } catch (_) { /* đã rollback */ }
    throw e;
  }
  bumpEtaVersion(ticket.doctorId, ticket.ticketDate);
  const { postCommit, ...publicExtra } = extra; // hàm postCommit không đưa vào payload sự kiện
  // thao tác biết sẵn chủ vé (đã đọc booking trong giao dịch) thì khỏi truy vấn lại
  const patientUserId = publicExtra.patientUserId !== undefined ? publicExtra.patientUserId : await patientUserIdOf(ticket);
  afterCommit(ticket, event, { patientUserId, ...publicExtra });
  if (typeof postCommit === "function") await postCommit();
  // Ghi nhận dữ liệu đối sánh AI: dự đoán lúc vào hàng, kết quả thực tế lúc khám xong (best-effort, không ảnh hưởng thao tác chính)
  if ((event === EVENT.CHECK_IN || event === EVENT.WALK_IN) && !publicExtra.idempotent) {
    runInBackground("ai-initial", () => etaDetail(ticket.id).then((e) => e && aiPredictions.recordInitial(e)));
  } else if (event === EVENT.FINISH) {
    runInBackground("ai-actual", () => aiPredictions.recordActual(ticket.id));
    runInBackground("feedback-invite", () => require("../feedbackService").inviteAfterVisit(ticket.id)); // mời người đặt lịch đánh giá
  }
  return getTicket(ticket.id);
};

/* ------------------------------ ghi: bệnh nhân vào hàng ------------------------------ */

/**
 * Check-in bằng mã lịch hẹn: `bookingId` (QR `MAS:CHECKIN:<id>`) HOẶC `code` (mã in trên vé/email, ví dụ "A3F09C12").
 * Idempotent: check-in lần 2 trả lại vé đang có.
 * Tra theo `code`: nhân viên (queue:checkin) tra mọi lịch hẹn; bệnh nhân chỉ tra trong lịch hẹn CỦA MÌNH
 * (mã không phải của mình trả NOT_FOUND giống mã không tồn tại, để không dò được mã của người khác).
 */
const checkIn = async ({ bookingId, code, actor }) =>
  run(async (t) => {
    const hasId = Number.isFinite(Number(bookingId)) && Number(bookingId) > 0;
    let where;
    if (hasId) where = { id: Number(bookingId) };
    else {
      const c = String(code || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{4,16}$/.test(c)) throw new QueueError("BAD_REQUEST", "Cần mã lịch hẹn (bookingId) hoặc mã vé hợp lệ (4–16 ký tự chữ/số)", 400);
      where = { code: c, ...(has(actor, P.CHECKIN) ? {} : { bookedByUserId: actor.id }) };
    }
    const booking = await lockRow(db.Appointment, where, t);
    if (!booking) throw notFound("Không tìm thấy lịch hẹn");
    // Lịch hẹn cũ chưa có người bệnh: lấy hồ sơ SELF của tài khoản đặt lịch (tạo nếu chưa có) để mọi lượt khám đều gắn bệnh nhân
    if (!booking.patientId) {
      let link = await db.AccountPatient.findOne({ where: { userId: booking.bookedByUserId, relationship: "SELF" }, raw: true, transaction: t });
      if (!link) {
        const u = await db.User.findOne({ where: { id: booking.bookedByUserId }, attributes: ["firstName", "lastName", "phoneNumber", "address"], raw: true, transaction: t });
        const person = await db.Patient.create({ fullName: `${(u && u.firstName) || ""} ${(u && u.lastName) || ""}`.trim() || `Tài khoản ${booking.bookedByUserId}`, phoneNumber: u && u.phoneNumber, address: u && u.address }, { transaction: t });
        link = await db.AccountPatient.create({ userId: booking.bookedByUserId, patientId: person.id, relationship: "SELF" }, { transaction: t });
      }
      await booking.update({ patientId: link.patientId }, { transaction: t });
    }
    const profile = await db.Patient.findOne({ where: { id: booking.patientId }, attributes: ["dateOfBirth"], raw: true, transaction: t });
    if (!has(actor, P.CHECKIN) && String(booking.bookedByUserId) !== String(actor.id)) throw forbid();
    if (booking.status !== "CONFIRMED") throw new QueueError("BOOKING_NOT_CONFIRMED", "Lịch hẹn chưa được xác nhận hoặc đã bị huỷ/hoàn tất", 409);
    if (booking.workDate !== todayDate()) throw new QueueError("NOT_TODAY", "Chỉ check-in được trong đúng ngày khám", 409);

    const existing = await lockRow(db.Visit, { bookingId: booking.id }, t);
    const now = new Date();
    const { shift, slotStart } = await slotInfo(booking.timeType, booking.workDate, t);
    // Bệnh nhân tự check-in: chỉ khi sắp đến giờ hẹn (nhân viên tại quầy thì không giới hạn)
    if (!has(actor, P.CHECKIN) && !canSelfCheckInNow(slotStart, now)) {
      const opens = selfCheckInOpensAt(slotStart);
      const hh = new Intl.DateTimeFormat("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Ho_Chi_Minh" }).format(opens);
      throw new QueueError("TOO_EARLY", `Chưa đến giờ check-in. Bạn có thể tự check-in từ ${hh} (hoặc nhờ lễ tân khi đến quầy)`, 409);
    }
    const ageReason = ageReasonOf(profile && profile.dateOfBirth);
    const priority = ageReason ? "PRIORITY" : "NORMAL";
    const sortAt = computeSortAt({ source: "APPOINTMENT", slotStart, checkInAt: now, priority });

    if (existing) {
      if (ACTIVE_STATUSES.includes(existing.status)) return { ticket: existing, extra: { idempotent: true, patientUserId: Number(booking.bookedByUserId) } };
      if (existing.status === STATUS.CANCELLED) {
        assertTransition(EVENT.REVIVE, existing);
        await existing.update({ status: STATUS.WAITING, checkInAt: now, checkedInBy: actor ? actor.id : null, sortAt, priority, priorityReasonCode: ageReason, triagedBy: null, triagedAt: null, triageNote: null, callCount: 0, calledAt: null }, { transaction: t });
        await logEvent(existing.id, EVENT.REVIVE, actor, { sortAt }, t);
        return { ticket: existing, extra: { patientUserId: Number(booking.bookedByUserId) } };
      }
      throw new QueueError("TICKET_CLOSED", "Lượt khám của lịch hẹn này đã kết thúc", 409);
    }

    const room = await resolveRoom({ doctorId: booking.doctorId, workDate: booking.workDate, timeType: booking.timeType }, t);
    const ticket = await createTicket(
      { bookingId: booking.id, roomId: room.id, doctorId: booking.doctorId, patientProfileId: booking.patientId, ticketDate: booking.workDate,
        shift, source: "APPOINTMENT", priority, priorityReasonCode: ageReason, checkInAt: now, sortAt },
      actor, EVENT.CHECK_IN, t
    );
    return { ticket, extra: { patientUserId: Number(booking.bookedByUserId) } };
  }, { event: EVENT.CHECK_IN });

/**
 * Các bác sĩ đang trực (ca hiện tại) kèm thời gian chờ dự kiến của MỘT vé vãng lai mới, xếp hạng chờ ngắn nhất trước.
 * Lọc theo chuyên khoa/phòng khám (tuỳ chọn). Bác sĩ chưa có phòng bị loại.
 * Ước tính dùng thời lượng trung bình thực tế của từng bác sĩ (không gọi AI cho từng ứng viên để giữ nhanh).
 */
const loadWalkInCandidates = async ({ specialtyId, priority = "NORMAL", now = new Date() } = {}) => {
  const today = todayDate();
  const shift = currentShift(now);
  const profileWhere = {};
  if (specialtyId) profileWhere.specialtyId = specialtyId;
  const profiles = await db.DoctorProfile.findAll({ where: profileWhere, attributes: ["doctorId"], raw: true });
  if (!profiles.length) return [];
  const ids = profiles.map((p) => Number(p.doctorId));

  // Mã khung giờ thuộc ca hiện tại + giờ bắt đầu thật của từng khung
  const slots = await db.TimeSlot.findAll({ attributes: ["code", "startTime", "shift"], raw: true });
  const slotMeta = new Map(slots.map((r) => [r.code, { start: String(r.startTime).slice(0, 5), shift: r.shift }]));
  const shiftCodes = [...slotMeta].filter(([, v]) => v.shift === shift).map(([k]) => k);
  if (!shiftCodes.length) return [];

  const onDuty = await db.Schedule.findAll({
    where: { doctorId: { [Op.in]: ids }, workDate: today, timeType: { [Op.in]: shiftCodes }, isClosed: false },
    attributes: ["doctorId"], raw: true,
  });
  const dutyIds = [...new Set(onDuty.map((r) => Number(r.doctorId)))];
  if (!dutyIds.length) return [];

  const [tickets, bookings, users] = await Promise.all([
    db.Visit.findAll({ where: { doctorId: { [Op.in]: dutyIds }, ticketDate: today, status: { [Op.in]: ACTIVE_STATUSES } }, raw: true }),
    db.Appointment.findAll({ where: { doctorId: { [Op.in]: dutyIds }, workDate: today, status: "CONFIRMED" }, attributes: ["id", "doctorId", "timeType"], raw: true }),
    db.User.findAll({ where: { id: { [Op.in]: dutyIds } }, attributes: ["id", "firstName", "lastName"], raw: true }),
  ]);
  const ticketed = new Set(
    bookings.length
      ? (await db.Visit.findAll({ where: { bookingId: { [Op.in]: bookings.map((b) => b.id) } }, attributes: ["bookingId"], raw: true })).map((t) => Number(t.bookingId))
      : []
  );
  const name = new Map(users.map((u) => [Number(u.id), `${u.firstName || ""} ${u.lastName || ""}`.trim()]));

  const out = [];
  for (const doctorId of dutyIds) {
    let room;
    try {
      room = await resolveRoom({ doctorId, workDate: today });
    } catch (e) {
      if (e instanceof QueueError) continue;
      throw e;
    }
    const active = tickets.filter((t) => Number(t.doctorId) === doctorId);
    const pending = bookings
      .filter((b) => Number(b.doctorId) === doctorId && !ticketed.has(Number(b.id)) && slotMeta.has(b.timeType))
      .map((b) => ({ id: b.id, slotStart: new Date(`${today}T${slotMeta.get(b.timeType).start}:00+07:00`) }));
    const proj = await projectWalkInWait(active, await historyAvgMinutes(doctorId), { priority, pending, now });
    out.push({
      doctorId, doctorName: name.get(doctorId) || null,
      room: { id: Number(room.id), code: room.code, name: room.name, floor: room.floor },
      waitingCount: active.filter((t) => t.status === STATUS.WAITING).length,
      inServiceCount: active.filter((t) => t.status !== STATUS.WAITING).length,
      expectedBookedArrivals: pending.filter((b) => b.slotStart <= now).length,
      waitMin: proj.waitMin, aheadCount: proj.aheadCount, estimatedStartAt: proj.estimatedStartAt, basis: proj.basis,
    });
  }
  return rankCandidates(out);
};

/** Gợi ý bác sĩ cho bệnh nhân vãng lai (nhân viên quầy xem bảng tải trước khi đăng ký). */
const suggestWalkInDoctors = async ({ specialtyId, priority = "NORMAL", actor }) => {
  if (!has(actor, P.WALKIN) && !has(actor, "queue:rebalance")) throw forbid();
  if (!["NORMAL", "PRIORITY", "EMERGENCY"].includes(priority)) throw new QueueError("BAD_REQUEST", "Mức ưu tiên không hợp lệ", 400);
  const candidates = await loadWalkInCandidates({ specialtyId: specialtyId || undefined, priority });
  return { shift: currentShift(), recommendedDoctorId: candidates.length ? candidates[0].doctorId : null, candidates };
};

/**
 * Đăng ký bệnh nhân vãng lai tại quầy (không có tài khoản/lịch hẹn).
 *  - Có doctorId: xếp đúng bác sĩ đó (như cũ).
 *  - Không có doctorId: cần specialtyId -> tự chọn bác sĩ đang trực có thời gian chờ ngắn nhất (cân bằng tải).
 *    Lý do chọn được ghi vào queue_events.payload (assignedBy/considered) để truy vết.
 */
const createWalkIn = async ({ doctorId, specialtyId, name, phone, dateOfBirth, gender, reason, patientId, priority = "NORMAL", actor }) => {
  let balance = null;
  if (!doctorId) {
    if (!has(actor, P.WALKIN)) throw forbid();
    if (!["NORMAL", "PRIORITY", "EMERGENCY"].includes(priority)) throw new QueueError("BAD_REQUEST", "Mức ưu tiên không hợp lệ", 400);
    if (!specialtyId) throw new QueueError("BAD_REQUEST", "Cần chọn bác sĩ hoặc chuyên khoa để hệ thống tự phân phòng", 400);
    const candidates = await loadWalkInCandidates({ specialtyId, priority });
    if (!candidates.length) throw new QueueError("NO_DOCTOR_AVAILABLE", "Hiện không có bác sĩ nào đang trực (có phòng) cho chuyên khoa này", 409);
    const best = candidates[0];
    doctorId = best.doctorId;
    balance = {
      assignedBy: "AUTO", chosenWaitMin: best.waitMin,
      considered: candidates.map((c) => ({ doctorId: c.doctorId, waitMin: c.waitMin, waiting: c.waitingCount })),
    };
  }
  return run(async (t) => {
    if (!has(actor, P.WALKIN)) throw forbid();
    // Chọn lại một bệnh nhân đã có (tái khám) thì lấy họ tên/SĐT từ hồ sơ; còn lại phải có họ tên
    let person = null;
    if (patientId) {
      person = await db.Patient.findOne({ where: { id: patientId }, raw: false, transaction: t });
      if (!person) throw new QueueError("BAD_REQUEST", "Không tìm thấy bệnh nhân đã chọn", 400);
      name = person.fullName;
      phone = person.phoneNumber;
      dateOfBirth = person.dateOfBirth;
    }
    if (!name || String(name).trim().length < 2) throw new QueueError("BAD_REQUEST", "Thiếu họ tên bệnh nhân", 400);
    const dob = parseDob(dateOfBirth);
    if (dateOfBirth && !dob) throw new QueueError("BAD_REQUEST", "Ngày sinh không hợp lệ", 400);
    // Trẻ nhỏ / người cao tuổi theo ngày sinh được ưu tiên tự động (khẩn cấp vẫn do người có quyền chọn)
    if (priority === "NORMAL" && isPriorityAge(dob)) priority = "PRIORITY";
    const priorityReasonCode = priority === "NORMAL" ? null : priority === "EMERGENCY" ? "CRITICAL" : (ageReasonOf(dob) || "OTHER_PRIORITY");
    if (!["NORMAL", "PRIORITY", "EMERGENCY"].includes(priority)) throw new QueueError("BAD_REQUEST", "Mức ưu tiên không hợp lệ", 400);
    if (priority === "EMERGENCY" && !has(actor, P.EMERGENCY)) throw forbid("Không có quyền ưu tiên khẩn cấp");
    const doctor = await db.DoctorProfile.findOne({ where: { doctorId }, attributes: ["doctorId"], raw: true, transaction: t });
    if (!doctor) throw new QueueError("BAD_REQUEST", "Không tìm thấy bác sĩ", 400);

    if (!person) person = await findOrCreatePatient({ name, phone, dob, gender }, t);

    const noteText = reason ? String(reason).trim().slice(0, 300) : null;
    const triageNote = priority === "EMERGENCY"
      ? (noteText ? `Khẩn cấp: ${noteText}` : "Đăng ký ở mức khẩn cấp")
      : noteText;

    const now = new Date();
    const ticketDate = todayDate();
    const room = await resolveRoom({ doctorId, workDate: ticketDate }, t);
    const sortAt = computeSortAt({ source: "WALK_IN", checkInAt: now, priority });
    const ticket = await createTicket(
      { roomId: room.id, doctorId, ticketDate, shift: currentShift(now), source: "WALK_IN", priority, priorityReasonCode,
        ...(priority === "EMERGENCY" ? { triagedBy: actor.id } : {}),
        ...(triageNote ? { triageNote } : {}),
        checkInAt: now, sortAt, patientProfileId: person.id,
        eventExtra: balance },
      actor, EVENT.WALK_IN, t
    );
    return { ticket };
  }, { event: EVENT.WALK_IN });
};

/* ------------------------------ ghi: bác sĩ xử lý ------------------------------ */

const doCall = async (ticket, actor, t, extraPayload = {}) => {
  assertTransition(EVENT.CALL, ticket);
  if (ticket.status === STATUS.CALLED && ticket.callCount >= CONFIG.MAX_CALLS) {
    throw new QueueError("MAX_CALLS", `Đã gọi đủ ${CONFIG.MAX_CALLS} lần, hãy đánh dấu vắng mặt`, 409);
  }
  await lockDoctorAndAssertFree(ticket, t);
  const head = await db.Visit.findOne({
    where: { doctorId: ticket.doctorId, ticketDate: ticket.ticketDate, status: STATUS.WAITING }, order: waitingOrder, raw: true, transaction: t,
  });
  const outOfOrder = ticket.status === STATUS.WAITING && head && Number(head.id) !== Number(ticket.id);
  const calledAt = new Date();
  await ticket.update({ status: STATUS.CALLED, calledAt, callCount: ticket.callCount + 1 }, { transaction: t });
  await db.VisitCall.create({ visitId: ticket.id, calledAt, calledBy: actor ? actor.id : null, channel: actor ? "DOCTOR" : "SYSTEM" }, { transaction: t });
  await logEvent(ticket.id, EVENT.CALL, actor, { callCount: ticket.callCount, outOfOrder: !!outOfOrder, ...extraPayload }, t);
};

const callTicket = ({ ticketId, actor }) =>
  run(async (t) => {
    const ticket = await lockTicket(ticketId, t);
    assertDoctorOf(ticket, actor);
    await doCall(ticket, actor, t);
    return { ticket, extra: { called: true } };
  }, { event: EVENT.CALL });

/** "Gọi số tiếp theo": chọn người đứng đầu hàng của chính bác sĩ (khẩn cấp > sortAt > id). */
const callNext = ({ doctorId, actor }) =>
  run(async (t) => {
    const id = doctorId || actor.id;
    if (String(id) !== String(actor.id) && !has(actor, P.ANY_DOCTOR)) throw forbid();
    await lockRow(db.User, { id }, t, { attributes: ["id"], paranoid: false });
    const next = await db.Visit.findOne({
      where: { doctorId: id, ticketDate: todayDate(), status: STATUS.WAITING }, order: waitingOrder, raw: false, lock: t.LOCK.UPDATE, transaction: t,
    });
    if (!next) throw new QueueError("QUEUE_EMPTY", "Không còn bệnh nhân đang chờ", 404);
    await doCall(next, actor, t);
    return { ticket: next, extra: { called: true } };
  }, { event: EVENT.CALL });

const startTicket = ({ ticketId, actor }) =>
  run(async (t) => {
    const ticket = await lockTicket(ticketId, t);
    assertDoctorOf(ticket, actor);
    assertTransition(EVENT.START, ticket, "Chỉ bắt đầu khám được khi bệnh nhân đã được gọi");
    await lockDoctorAndAssertFree(ticket, t);
    await ticket.update({ status: STATUS.IN_PROGRESS, startedAt: new Date() }, { transaction: t });
    await logEvent(ticket.id, EVENT.START, actor, null, t);
    return { ticket };
  }, { event: EVENT.START });

/**
 * Hoàn thành ca khám. Có thể kèm bệnh án `encounter` = { exam: {diagnosis, clinicalExam, detailExam, conclusion, advice, allergy}, prescription: [...], examFee }:
 * khi đó bệnh án, các dòng thuốc và hoá đơn (tiền khám + tiền thuốc) được ghi cùng giao dịch với việc hoàn thành.
 */
const finishTicket = ({ ticketId, actor, encounter }) =>
  run(async (t) => {
    const ticket = await lockTicket(ticketId, t);
    assertDoctorOf(ticket, actor);
    assertTransition(EVENT.FINISH, ticket, "Chỉ hoàn thành được ca đang khám");
    const finishedAt = new Date();
    const durationMin = Math.round(((finishedAt - new Date(ticket.startedAt)) / 60000) * 100) / 100;
    await ticket.update({ status: STATUS.COMPLETED, finishedAt }, { transaction: t });
    await logEvent(ticket.id, EVENT.FINISH, actor, { durationMin }, t);
    // Hoàn thành lượt khám: lập hoá đơn UNPAID (tiền khám theo giá của bác sĩ) và đóng lịch hẹn ở trạng thái FULFILLED — cùng một giao dịch
    let examFee;
    if (encounter && encounter.examFee !== undefined && encounter.examFee !== null && encounter.examFee !== "") {
      examFee = Number(encounter.examFee);
      if (!Number.isInteger(examFee) || examFee < 0 || examFee > 1e9) throw new QueueError("BAD_REQUEST", "Tiền khám phải là số nguyên không âm", 400);
    }
    const lines = encounter ? encounterService.toLines(encounter.prescription) : [];
    await billing.createInvoice({ visitId: ticket.id, doctorId: ticket.doctorId, examFee, medicines: lines.map((l) => ({ description: l.name, quantity: l.quantity, unitPrice: l.unitPrice })) }, t);
    if (encounter) await encounterService.saveEncounter({ visitId: ticket.id, doctorId: ticket.doctorId, exam: encounter.exam || {}, prescription: encounter.prescription || [] }, t);
    if (ticket.bookingId) await db.Appointment.update({ status: "FULFILLED" }, { where: { id: ticket.bookingId, status: "CONFIRMED" }, transaction: t });
    return { ticket };
  }, { event: EVENT.FINISH });

/**
 * Vắng mặt: phải đã gọi đủ MAX_CALLS lần.
 *  - Lần đầu: xếp lại cuối hàng (WAITING), cho bệnh nhân thêm một cơ hội.
 *  - Lần hai: kết thúc (NO_SHOW) và huỷ lịch hẹn (nhả khung giờ).
 */
/** Phần lõi đánh vắng mặt (dùng chung cho bác sĩ bấm tay và tự động): lần 1 xếp lại cuối hàng, lần 2 kết thúc + huỷ lịch hẹn. */
const applyNoShow = async (ticket, actor, t, payload = {}) => {
  const requeued = await db.QueueEvent.count({ where: { ticketId: ticket.id, eventType: EVENT.NO_SHOW_REQUEUE }, transaction: t });
  if (requeued === 0) {
    const sortAt = new Date();
    await ticket.update({ status: STATUS.WAITING, callCount: 0, calledAt: null, sortAt }, { transaction: t });
    await logEvent(ticket.id, EVENT.NO_SHOW_REQUEUE, actor, { sortAt, ...payload }, t);
    return { ticket, extra: { requeued: true } };
  }
  await ticket.update({ status: STATUS.NO_SHOW }, { transaction: t });
  await logEvent(ticket.id, EVENT.NO_SHOW, actor, { final: true, ...payload }, t);
  const bookingId = ticket.bookingId;
  return {
    ticket,
    extra: {
      postCommit: async () => {
        if (!bookingId) return;
        try {
          await require("../bookingService").cancelBookingById(bookingId, { force: true, reason: "NO_SHOW" });
        } catch (e) {
          logger.error("[Queue] không huỷ được lịch hẹn sau NO_SHOW:", e.message);
        }
      },
    },
  };
};

const markNoShow = ({ ticketId, actor }) =>
  run(async (t) => {
    const ticket = await lockTicket(ticketId, t);
    assertDoctorOf(ticket, actor);
    assertTransition(EVENT.NO_SHOW, ticket, "Chỉ đánh vắng mặt được bệnh nhân đã được gọi");
    if (ticket.callCount < CONFIG.MAX_CALLS) {
      throw new QueueError("NOT_ENOUGH_CALLS", `Cần gọi tối thiểu ${CONFIG.MAX_CALLS} lần (đã gọi ${ticket.callCount})`, 409);
    }
    return applyNoShow(ticket, actor, t);
  }, { event: EVENT.NO_SHOW });

/**
 * Tự đánh vắng mặt: vé đang CALLED quá `timeoutMin` phút kể từ lần gọi gần nhất mà bác sĩ không xử lý
 * (bệnh nhân không đến, bác sĩ quên bấm) -> coi như vắng mặt, giải phóng bác sĩ.
 * Không cần đủ MAX_CALLS (đó là ràng buộc cho thao tác tay). Ghi payload {auto:true, timeoutMin}, actor = null (hệ thống).
 * An toàn khi nhiều tiến trình chạy chồng: khoá dòng vé rồi kiểm tra lại điều kiện trước khi đổi.
 */
const autoNoShow = async ({ now = new Date(), timeoutMin = CONFIG.AUTO_NOSHOW_MIN } = {}) => {
  const cutoff = new Date(now.getTime() - timeoutMin * 60 * 1000);
  const stale = await db.Visit.findAll({
    where: { status: STATUS.CALLED, calledAt: { [Op.lt]: cutoff } }, attributes: ["id"], raw: true,
  });
  const out = { checked: stale.length, requeued: 0, noShow: 0, skipped: 0 };
  for (const { id } of stale) {
    try {
      await run(async (t) => {
        const ticket = await lockTicket(id, t);
        if (ticket.status !== STATUS.CALLED || !ticket.calledAt || new Date(ticket.calledAt) >= cutoff) {
          out.skipped += 1; // bác sĩ vừa xử lý/gọi lại trong lúc chờ khoá
          return { ticket };
        }
        const r = await applyNoShow(ticket, null, t, { auto: true, timeoutMin, callCount: ticket.callCount });
        if (r.extra.requeued) out.requeued += 1; else out.noShow += 1;
        return r;
      }, { event: EVENT.NO_SHOW });
    } catch (e) {
      out.skipped += 1;
      logger.error(`[Queue] tự đánh vắng mặt vé ${id} lỗi:`, e.message);
    }
  }
  return out;
};

/**
 * Chuyển vé sang phòng/bác sĩ khác (điều phối viên, quyền queue:rebalance) khi một phòng quá tải.
 *  - Chỉ vé WAITING của HÔM NAY và chỉ bệnh nhân VÃNG LAI. Vé đã đặt đúng bác sĩ không được tự ý chuyển
 *    (mâu thuẫn "đặt theo bác sĩ mong muốn", xem DanhGia_NangCap_HeThong.md mục 7).
 *  - Đích phải cùng chuyên khoa và đang trực (có phòng). Không nêu toDoctorId: hệ thống chọn bác sĩ chờ ngắn nhất,
 *    và chỉ chuyển nếu thật sự chờ ít hơn phòng hiện tại.
 *  - Bệnh nhân KHÔNG mất lượt: giữ nguyên giờ vào hàng, mức ưu tiên và sortAt; chỉ đổi phòng/bác sĩ và cấp số mới ở phòng đích.
 *  - Bắt buộc nêu lý do; ghi queue_events (TRANSFER) với phòng/số cũ và mới.
 */
const transferTicket = async ({ ticketId, toDoctorId, reason, actor }) => {
  if (!has(actor, P.REBALANCE)) throw forbid();
  if (!reason || String(reason).trim().length < 3) throw new QueueError("BAD_REQUEST", "Cần nêu lý do chuyển phòng", 400);
  const cur = await db.Visit.findOne({ where: { id: ticketId }, raw: true });
  if (!cur) throw notFound("Không tìm thấy vé");
  if (cur.bookingId || cur.source !== "WALK_IN") {
    throw new QueueError("NOT_ALLOWED", "Bệnh nhân đã đặt lịch theo bác sĩ không được tự ý chuyển phòng; chỉ chuyển được bệnh nhân vãng lai", 409);
  }
  if (cur.status !== STATUS.WAITING) throw new QueueError("INVALID_TRANSITION", "Chỉ chuyển phòng được khi bệnh nhân đang chờ", 409);
  if (cur.ticketDate !== todayDate()) throw new QueueError("NOT_ALLOWED", "Chỉ chuyển được vé của hôm nay", 409);

  const profile = await db.DoctorProfile.findOne({ where: { doctorId: cur.doctorId }, attributes: ["specialtyId"], raw: true });
  const candidates = await loadWalkInCandidates({ specialtyId: profile ? profile.specialtyId : undefined, priority: cur.priority });
  const here = candidates.find((c) => Number(c.doctorId) === Number(cur.doctorId));
  let target;
  let assignedBy = "MANUAL";
  if (toDoctorId) {
    if (Number(toDoctorId) === Number(cur.doctorId)) throw new QueueError("BAD_REQUEST", "Vé đang ở bác sĩ này rồi", 400);
    target = candidates.find((c) => Number(c.doctorId) === Number(toDoctorId));
    if (!target) throw new QueueError("TARGET_UNAVAILABLE", "Bác sĩ đích không đang trực hoặc không cùng chuyên khoa", 409);
  } else {
    assignedBy = "AUTO";
    target = candidates.find((c) => Number(c.doctorId) !== Number(cur.doctorId));
    if (!target) throw new QueueError("NO_DOCTOR_AVAILABLE", "Không có phòng nào khác cùng chuyên khoa đang trực", 409);
    if (here && target.waitMin !== null && here.waitMin !== null && target.waitMin >= here.waitMin) {
      throw new QueueError("NO_BETTER_ROOM", "Không có phòng nào chờ ngắn hơn phòng hiện tại", 409);
    }
  }

  return run(async (t) => {
    const ticket = await lockTicket(ticketId, t);
    assertTransition(EVENT.TRANSFER, ticket, "Chỉ chuyển phòng được khi bệnh nhân đang chờ");
    const room = await db.Room.findOne({ where: { id: target.room.id }, attributes: ["id", "code"], raw: true, transaction: t });
    if (!room) throw notFound("Không tìm thấy phòng đích");
    const seq = await nextSeq(room.id, ticket.ticketDate, ticket.shift, t);
    const from = { doctorId: Number(ticket.doctorId), roomId: Number(ticket.roomId), displayNo: ticket.displayNo, shift: ticket.shift, ticketDate: ticket.ticketDate };
    await ticket.update({ roomId: room.id, doctorId: target.doctorId, seq, displayNo: formatDisplayNo(room.code, seq), callCount: 0, calledAt: null }, { transaction: t });
    await logEvent(ticket.id, EVENT.TRANSFER, actor, {
      reason: String(reason).trim(), assignedBy,
      fromDoctorId: from.doctorId, fromRoomId: from.roomId, fromDisplayNo: from.displayNo,
      toDoctorId: Number(target.doctorId), toRoomId: Number(room.id), toDisplayNo: ticket.displayNo,
      fromWaitMin: here ? here.waitMin : null, toWaitMin: target.waitMin,
    }, t);
    return {
      ticket,
      // phòng cũ cũng cần làm mới bảng bác sĩ / màn hình / ETA
      extra: { postCommit: async () => afterCommit({ ...from, id: ticket.id, status: STATUS.WAITING }, EVENT.TRANSFER, { transferredOut: true }) },
    };
  }, { event: EVENT.TRANSFER });
};

/* ------------------------------ ghi: bệnh nhân / lễ tân ------------------------------ */

/** Xin dời lượt: nhường cho POSTPONE_AHEAD người phía sau, tối đa MAX_POSTPONE lần. */
const postpone = ({ ticketId, actor }) =>
  run(async (t) => {
    const ticket = await lockTicket(ticketId, t);
    await assertOwnerOrStaff(ticket, actor, t);
    assertTransition(EVENT.POSTPONE, ticket, "Chỉ dời lượt được khi đang chờ");
    if (ticket.priority === "EMERGENCY") throw new QueueError("NOT_ALLOWED", "Ca khẩn cấp không được dời lượt", 409);
    if (ticket.postponedCount >= CONFIG.MAX_POSTPONE) throw new QueueError("MAX_POSTPONE", `Chỉ được dời lượt tối đa ${CONFIG.MAX_POSTPONE} lần`, 409);
    const others = (await db.Visit.findAll({
      where: { doctorId: ticket.doctorId, ticketDate: ticket.ticketDate, status: STATUS.WAITING, id: { [Op.ne]: ticket.id } }, raw: true, transaction: t,
    })).sort(compareTickets);
    const mine = ticket.get({ plain: true });
    const after = others.filter((o) => compareTickets(mine, o) < 0);
    const sortAt = postponeSortAt(after);
    const from = ticket.sortAt;
    await ticket.update({ sortAt, postponedCount: ticket.postponedCount + 1 }, { transaction: t });
    await logEvent(ticket.id, EVENT.POSTPONE, actor, { from, to: sortAt, postponedCount: ticket.postponedCount }, t);
    return { ticket };
  }, { event: EVENT.POSTPONE });

/** Ưu tiên khẩn cấp: bắt buộc nêu lý do (lưu vào nhật ký), vé nhảy lên đầu hàng. */
const emergency = ({ ticketId, reason, actor }) =>
  run(async (t) => {
    if (!has(actor, P.EMERGENCY)) throw forbid();
    if (!reason || String(reason).trim().length < 3) throw new QueueError("BAD_REQUEST", "Cần nêu lý do ưu tiên khẩn cấp", 400);
    const ticket = await lockTicket(ticketId, t);
    assertTransition(EVENT.EMERGENCY, ticket, "Chỉ nâng ưu tiên khẩn cấp được cho bệnh nhân đang chờ");
    if (ticket.priority === "EMERGENCY") throw new QueueError("ALREADY", "Vé đã ở mức khẩn cấp", 409);
    await ticket.update({ priority: "EMERGENCY", priorityReasonCode: "CRITICAL", triagedBy: actor.id, triagedAt: new Date(), triageNote: String(reason).trim().slice(0, 500), sortAt: new Date() }, { transaction: t });
    await logEvent(ticket.id, EVENT.EMERGENCY, actor, { reason: String(reason).trim() }, t);
    return { ticket };
  }, { event: EVENT.EMERGENCY });

const cancel = ({ ticketId, actor }) =>
  run(async (t) => {
    const ticket = await lockTicket(ticketId, t);
    await assertOwnerOrStaff(ticket, actor, t);
    assertTransition(EVENT.CANCEL, ticket, "Chỉ huỷ được khi đang chờ");
    await ticket.update({ status: STATUS.CANCELLED }, { transaction: t });
    await logEvent(ticket.id, EVENT.CANCEL, actor, null, t);
    return { ticket };
  }, { event: EVENT.CANCEL });

/* ------------------------------ đọc ------------------------------ */

const TICKET_INCLUDE = [
  { model: db.Room, as: "room", attributes: ["id", "code", "name", "floor"] },
  { model: db.User, as: "doctor", attributes: ["id", "firstName", "lastName"] },
  { model: db.Patient, as: "profile", attributes: ["id", "fullName", "dateOfBirth", "phoneNumber", "gender"], required: false },
  {
    model: db.Appointment, as: "booking", attributes: ["id", "code", "bookedByUserId", "timeType", "status"], required: false,
    include: [{ model: db.User, as: "patientData", attributes: ["firstName", "lastName"] }],
  },
];

/** Thời lượng khám trung bình thực tế của bác sĩ (phút) từ 30 ca COMPLETED gần nhất; null nếu chưa có dữ liệu. */
const historyAvgMinutes = async (doctorId) => {
  const [row] = await db.sequelize.query(
    `SELECT AVG(TIMESTAMPDIFF(SECOND, started_at, finished_at)) / 60 AS avg_min FROM (
       SELECT started_at, finished_at FROM visits
       WHERE doctor_id = ? AND status = 'COMPLETED' AND started_at IS NOT NULL AND finished_at IS NOT NULL
         AND TIMESTAMPDIFF(SECOND, started_at, finished_at) >= 1 -- loại ca bấm nhầm (0 giây)
       ORDER BY finished_at DESC LIMIT 30) x`,
    { replacements: [doctorId], type: db.Sequelize.QueryTypes.SELECT }
  );
  const v = row && row.avg_min !== null ? Number(row.avg_min) : null;
  return v && v > 0 ? Math.min(60, Math.max(3, v)) : null;
};

const publicTicket = (t, eta) => {
  const patientName = (t.profile && t.profile.fullName)
    || (t.booking && t.booking.patientData ? `${t.booking.patientData.firstName} ${t.booking.patientData.lastName}`.trim() : null);
  return {
    id: Number(t.id), displayNo: t.displayNo, seq: t.seq, status: t.status, priority: t.priority, priorityReason: t.priorityReasonCode || null, source: t.source,
    ticketDate: t.ticketDate, shift: t.shift,
    room: t.room ? { id: Number(t.room.id), code: t.room.code, name: t.room.name, floor: t.room.floor } : { id: Number(t.roomId) },
    doctor: t.doctor ? { id: Number(t.doctor.id), name: `${t.doctor.firstName} ${t.doctor.lastName}`.trim() } : { id: Number(t.doctorId) },
    patientName, patientId: t.profile && t.profile.id ? Number(t.profile.id) : null,
    patientUserId: t.booking && t.booking.bookedByUserId ? Number(t.booking.bookedByUserId) : null,
    phoneNumber: (t.profile && t.profile.phoneNumber) || null,
    dateOfBirth: (t.profile && t.profile.dateOfBirth) || null,
    gender: t.profile && t.profile.gender ? t.profile.gender : null,
    note: t.triageNote || null,
    booking: t.booking ? { id: Number(t.booking.id), code: t.booking.code, status: t.booking.status } : null,
    checkInAt: t.checkInAt, calledAt: t.calledAt, startedAt: t.startedAt, finishedAt: t.finishedAt,
    callCount: t.callCount, postponedCount: t.postponedCount,
    ...(eta ? { aheadCount: eta.aheadCount, estimatedWaitMin: eta.waitMinutes, estimatedStartAt: eta.estimatedStartAt, etaBasis: eta.basis,
      predictedDurationMin: Math.round(eta.durationMin * 10) / 10,
      ...(eta.basis === "ml" ? { predictedDurationRangeMin: [eta.p10, eta.p90], modelVersion: eta.modelVersion } : {}) } : {}),
  };
};

const loadPlain = (where, extra = {}) =>
  db.Visit.findAll({ where, include: TICKET_INCLUDE, raw: false, ...extra }).then((rows) => rows.map((r) => r.get({ plain: true })));

/**
 * ETA cho tất cả vé đang hoạt động của một bác sĩ trong ngày.
 * Thời lượng từng ca: AI Service (gọi MỘT lần theo lô) -> trung bình lịch sử của bác sĩ -> mặc định. AI lỗi/tắt thì tự dùng dự phòng.
 */
const computeEta = async (doctorId, ticketDate) => {
  const active = await db.Visit.findAll({
    where: { doctorId, ticketDate, status: { [Op.in]: ACTIVE_STATUSES } }, raw: true,
  });
  const avg = await historyAvgMinutes(doctorId);
  const durations = await queueAi.predictDurations(active, { doctorId, avgMinutes: avg });
  return estimateForDoctor(active, avg, new Date(), { durations });
};

/**
 * Gộp các lần tính ETA đồng thời của cùng một bác sĩ/ngày khi dữ liệu chưa đổi (cùng phiên bản): khi nhiều người check-in cùng lúc,
 * thay vì mỗi yêu cầu tự đọc hàng đợi + gọi AI, chỉ một lần tính được chia sẻ. Không cache sau khi xong => không bao giờ trả số cũ.
 */
const etaForDoctor = (doctorId, ticketDate) => {
  const key = etaKey(doctorId, ticketDate);
  const ver = etaVersions.get(key) || 0;
  const cur = etaInflight.get(key);
  if (cur && cur.ver === ver) return cur.promise;
  const promise = computeEta(doctorId, ticketDate).finally(() => {
    const now = etaInflight.get(key);
    if (now && now.promise === promise) etaInflight.delete(key);
  });
  etaInflight.set(key, { ver, promise });
  return promise;
};

/** Chi tiết ETA nội bộ của một vé (kèm thời lượng đã dùng, phiên bản mô hình, baseline) – dùng để ghi ai_predictions. */
const etaDetail = async (ticketId) => {
  const t = await db.Visit.findOne({ where: { id: ticketId }, raw: true });
  if (!t || !ACTIVE_STATUSES.includes(t.status)) return null;
  const etas = await etaForDoctor(t.doctorId, t.ticketDate);
  const e = etas.get(Number(t.id));
  return e ? { ticketId: Number(t.id), ...e } : null;
};

const getTicket = async (id) => {
  const [t] = await loadPlain({ id });
  if (!t) throw notFound("Không tìm thấy vé");
  const etas = ACTIVE_STATUSES.includes(t.status) ? await etaForDoctor(t.doctorId, t.ticketDate) : new Map();
  return publicTicket(t, etas.get(Number(t.id)));
};

/** Bảng điều khiển của bác sĩ: đang xử lý, hàng chờ (đã sắp + ETA), đã xong hôm nay. */
const getDoctorBoard = async ({ doctorId, date, actor }) => {
  if (String(doctorId) !== String(actor.id) && !has(actor, P.ANY_DOCTOR)) throw forbid();
  const ticketDate = date ? msToDate(date) : todayDate();
  const rows = await loadPlain({ doctorId, ticketDate });
  const etas = await etaForDoctor(doctorId, ticketDate);
  const out = (t) => publicTicket(t, etas.get(Number(t.id)));
  const waiting = rows.filter((t) => t.status === STATUS.WAITING).sort(compareTickets).map(out);
  const current = rows.filter((t) => [STATUS.CALLED, STATUS.IN_PROGRESS].includes(t.status)).map(out);
  const done = rows.filter((t) => t.status === STATUS.COMPLETED).sort((a, b) => new Date(b.finishedAt) - new Date(a.finishedAt));
  const avg = await historyAvgMinutes(doctorId);
  return {
    ticketDate, current, waiting,
    done: done.slice(0, 10).map(out),
    stats: {
      waiting: waiting.length, done: done.length,
      noShow: rows.filter((t) => t.status === STATUS.NO_SHOW).length,
      cancelled: rows.filter((t) => t.status === STATUS.CANCELLED).length,
      avgDurationMin: avg ? Math.round(avg * 10) / 10 : null,
    },
  };
};

/**
 * Danh sách phân loại cho người có quyền nâng khẩn cấp (điều dưỡng/bác sĩ): mọi vé ĐANG CHỜ hôm nay, nhóm theo phòng,
 * mỗi phòng đã sắp theo thứ tự gọi (khẩn cấp trước). Có tên bệnh nhân vì người phân loại phải nhận diện đúng người
 * (khác màn hình TV). Chỉ đọc; việc nâng ưu tiên vẫn đi qua emergency() để có lý do + nhật ký.
 */
const getTriageList = async ({ actor }) => {
  if (!has(actor, P.EMERGENCY)) throw forbid();
  const ticketDate = todayDate();
  const rows = await loadPlain({ ticketDate, status: STATUS.WAITING });
  const etaByDoctor = new Map();
  for (const doctorId of new Set(rows.map((t) => String(t.doctorId)))) etaByDoctor.set(doctorId, await etaForDoctor(Number(doctorId), ticketDate));
  const byRoom = new Map();
  for (const t of rows.sort(compareTickets)) {
    const key = String(t.roomId);
    if (!byRoom.has(key)) byRoom.set(key, { room: t.room ? { id: Number(t.room.id), code: t.room.code, name: t.room.name, floor: t.room.floor } : { id: Number(t.roomId) }, tickets: [] });
    const etas = etaByDoctor.get(String(t.doctorId));
    byRoom.get(key).tickets.push(publicTicket(t, etas && etas.get(Number(t.id))));
  }
  const rooms = [...byRoom.values()].sort((a, b) => String(a.room.code || "").localeCompare(String(b.room.code || "")));
  return { ticketDate, rooms, total: rows.length, generatedAt: new Date() };
};

/** Danh sách lịch hẹn hôm nay cho quầy lễ tân tra cứu theo tên/SĐT/mã vé và check-in 1 chạm. */
const getTodayBookings = async ({ q, status, actor }) => {
  if (!has(actor, P.CHECKIN) && !has(actor, "booking:read:any")) throw forbid();
  const today = todayDate();
  const statusFilter = status && ["CONFIRMED", "HELD", "FULFILLED", "CANCELLED", "NO_SHOW"].includes(status)
    ? [status]
    : ["CONFIRMED", "HELD", "FULFILLED", "CANCELLED", "NO_SHOW"];

  const rows = await db.Appointment.findAll({
    where: { workDate: today, status: { [Op.in]: statusFilter } },
    include: [
      { model: db.Patient, as: "patient", attributes: ["id", "fullName", "phoneNumber", "dateOfBirth", "gender"], required: false },
      { model: db.User, as: "patientData", attributes: ["id", "firstName", "lastName", "phoneNumber"], required: false },
      { model: db.User, as: "doctorData", attributes: ["id", "firstName", "lastName"], required: false },
      { model: db.AllCode, as: "timeTypeDataPatient", attributes: ["valueVi", "valueEn"], required: false },
    ],
    order: [["id", "ASC"]],
    raw: false,
  });

  const plain = rows.map((r) => r.get({ plain: true }));
  const bookingIds = plain.map((b) => Number(b.id));
  const [visits, slots] = await Promise.all([
    bookingIds.length
      ? db.Visit.findAll({
          where: { bookingId: { [Op.in]: bookingIds } },
          include: [{ model: db.Room, as: "room", attributes: ["id", "code", "name", "floor"] }],
          raw: false,
        }).then((v) => v.map((r) => r.get({ plain: true })))
      : [],
    db.TimeSlot.findAll({ attributes: ["code", "startTime"], raw: true }),
  ]);

  const visitByBooking = new Map(visits.map((v) => [Number(v.bookingId), v]));
  const startByCode = new Map(slots.map((s) => [s.code, String(s.startTime || "99:99").slice(0, 5)]));

  const term = String(q || "").trim().toLowerCase();
  const out = plain
    .map((b) => {
      const patientName = (b.patient && b.patient.fullName)
        || (b.patientData ? `${b.patientData.firstName || ""} ${b.patientData.lastName || ""}`.trim() : "Bệnh nhân");
      const phoneNumber = (b.patient && b.patient.phoneNumber) || (b.patientData && b.patientData.phoneNumber) || "";
      const doctorName = b.doctorData ? `${b.doctorData.firstName || ""} ${b.doctorData.lastName || ""}`.trim() : "";
      const v = visitByBooking.get(Number(b.id));
      return {
        id: Number(b.id),
        code: b.code || null,
        status: b.status,
        doctorId: Number(b.doctorId),
        rescheduleCount: Number(b.rescheduleCount || 0),
        timeType: b.timeType,
        timeLabel: (b.timeTypeDataPatient && b.timeTypeDataPatient.valueVi) || b.timeType,
        slotStart: startByCode.get(b.timeType) || "99:99",
        patientName,
        phoneNumber,
        dateOfBirth: (b.patient && b.patient.dateOfBirth) || null,
        doctorName,
        symptoms: b.symptoms || null,
        ticket: v ? {
          id: Number(v.id),
          displayNo: v.displayNo,
          status: v.status,
          roomName: v.room ? v.room.name : null,
          callCount: v.callCount,
          postponedCount: v.postponedCount,
        } : null,
      };
    })
    .filter((item) => {
      if (!term) return true;
      return (
        item.patientName.toLowerCase().includes(term) ||
        item.phoneNumber.toLowerCase().includes(term) ||
        String(item.code || "").toLowerCase().includes(term) ||
        item.doctorName.toLowerCase().includes(term)
      );
    })
    .sort((a, b) => a.slotStart.localeCompare(b.slotStart) || a.id - b.id);

  return { date: today, bookings: out, maxReschedules: require("../bookingService").MAX_RESCHEDULES };
};

/** Danh sách vé đã cấp hôm nay cho quầy lễ tân (lọc tuỳ chọn theo source WALK_IN/APPOINTMENT và từ khoá). */
const getTodayTickets = async ({ source, q, actor }) => {
  if (!has(actor, P.CHECKIN) && !has(actor, P.WALKIN)) throw forbid();
  const today = todayDate();
  const where = { ticketDate: today };
  if (source && ["WALK_IN", "APPOINTMENT"].includes(source)) where.source = source;
  const rows = await loadPlain(where, { order: [["id", "DESC"]] });
  const term = String(q || "").trim().toLowerCase();
  const tickets = rows
    .map((t) => publicTicket(t))
    .filter((t) => {
      if (!term) return true;
      return (
        String(t.displayNo || "").toLowerCase().includes(term) ||
        String(t.patientName || "").toLowerCase().includes(term) ||
        String(t.phoneNumber || "").toLowerCase().includes(term) ||
        String((t.doctor && t.doctor.name) || "").toLowerCase().includes(term) ||
        String((t.room && t.room.name) || "").toLowerCase().includes(term)
      );
    });
  return { date: today, tickets };
};

/** Vé hôm nay của bệnh nhân (kèm vị trí và ETA). */
const getMyTickets = async ({ userId }) => {
  const ticketDate = todayDate();
  const bookings = await db.Appointment.findAll({ where: { bookedByUserId: userId, workDate: ticketDate }, attributes: ["id"], raw: true });
  if (!bookings.length) return [];
  const rows = await loadPlain({ bookingId: { [Op.in]: bookings.map((b) => b.id) }, ticketDate });
  const cache = new Map();
  const result = [];
  for (const t of rows) {
    if (!cache.has(t.doctorId) && ACTIVE_STATUSES.includes(t.status)) cache.set(t.doctorId, await etaForDoctor(t.doctorId, ticketDate));
    const eta = cache.get(t.doctorId);
    result.push(publicTicket(t, eta && eta.get(Number(t.id))));
  }
  return result;
};

/** Dữ liệu cho màn hình TV sảnh: chỉ số thứ tự (không lộ tên bệnh nhân). */
const getRoomDisplay = async ({ roomId, date }) => {
  const ticketDate = date ? msToDate(date) : todayDate();
  const room = await db.Room.findOne({ where: { id: roomId }, attributes: ["id", "code", "name", "floor"], raw: true });
  if (!room) throw notFound("Không tìm thấy phòng");
  const rows = await loadPlain({ roomId, ticketDate, status: { [Op.in]: ACTIVE_STATUSES } });
  const doctorName = (t) => (t.doctor ? `${t.doctor.firstName} ${t.doctor.lastName}`.trim() : "");
  const serving = rows
    .filter((t) => [STATUS.CALLED, STATUS.IN_PROGRESS].includes(t.status))
    .sort((a, b) => new Date(b.calledAt) - new Date(a.calledAt))
    .map((t) => ({ ticketId: Number(t.id), displayNo: t.displayNo, status: t.status, doctorName: doctorName(t), calledAt: t.calledAt, callCount: t.callCount }));
  const next = rows
    .filter((t) => t.status === STATUS.WAITING)
    .sort(compareTickets)
    .slice(0, 5)
    .map((t) => ({ ticketId: Number(t.id), displayNo: t.displayNo, doctorName: doctorName(t) }));
  return { room, ticketDate, serving, next, generatedAt: new Date() };
};

/** Vé đang hoạt động của một bác sĩ kèm ETA mới nhất, nhóm theo bệnh nhân – dùng để đẩy cập nhật realtime tới điện thoại bệnh nhân. */
const getActiveTicketsForPush = async ({ doctorId, ticketDate }) => {
  const rows = await loadPlain({ doctorId, ticketDate, status: { [Op.in]: ACTIVE_STATUSES } });
  const etas = await etaForDoctor(doctorId, ticketDate);
  return rows
    .filter((t) => t.booking && t.booking.bookedByUserId)
    .map((t) => ({ patientUserId: Number(t.booking.bookedByUserId), ticket: publicTicket(t, etas.get(Number(t.id))) }));
};

/** Snapshot đầy đủ của phòng để đẩy qua socket (TV + bảng bác sĩ). */
const getRoomSnapshot = ({ roomId, ticketDate }) => getRoomDisplay({ roomId, date: ticketDate });

/* ------------------------------ quản lý phòng ------------------------------ */

const listRooms = async () => db.Room.findAll({ order: [["code", "ASC"]], raw: true });

const createRoom = async ({ specialtyId, code, name, floor }, actor) => {
  if (!has(actor, P.ROOM)) throw forbid();
  if (!code || !name) throw new QueueError("BAD_REQUEST", "Thiếu code hoặc name", 400);
  try {
    return await db.Room.create({ specialtyId: specialtyId || null, code: String(code).trim(), name: String(name).trim(), floor: floor || null, isActive: true });
  } catch (e) {
    if (e.original && e.original.code === "ER_DUP_ENTRY") throw new QueueError("DUPLICATE", "Mã phòng đã tồn tại", 409);
    if (e.original && e.original.code === "ER_NO_REFERENCED_ROW_2") throw new QueueError("BAD_REQUEST", "Chuyên khoa không tồn tại", 400);
    throw e;
  }
};

const updateRoom = async (id, patch, actor) => {
  if (!has(actor, P.ROOM)) throw forbid();
  const room = await db.Room.findOne({ where: { id }, raw: false });
  if (!room) throw notFound("Không tìm thấy phòng");
  const allowed = {};
  for (const k of ["specialtyId", "code", "name", "floor", "isActive"]) if (patch[k] !== undefined) allowed[k] = patch[k];
  try {
    await room.update(allowed);
  } catch (e) {
    if (e.original && e.original.code === "ER_DUP_ENTRY") throw new QueueError("DUPLICATE", "Mã phòng đã tồn tại trong phòng khám này", 409);
    throw e;
  }
  return room.get({ plain: true });
};

/** Gán phòng cho mọi khung giờ của một bác sĩ trong một ngày. */
const assignRoom = async ({ doctorId, date, roomId }, actor) => {
  if (!has(actor, P.ROOM)) throw forbid();
  const workDate = msToDate(date);
  if (!workDate) throw new QueueError("BAD_REQUEST", "Ngày không hợp lệ", 400);
  const room = await db.Room.findOne({ where: { id: roomId, isActive: true }, raw: true });
  if (!room) throw new QueueError("BAD_REQUEST", "Phòng không tồn tại hoặc đã tắt", 400);
  const profile = await db.DoctorProfile.findOne({ where: { doctorId }, attributes: ["doctorId"], raw: true });
  if (!profile) throw new QueueError("BAD_REQUEST", "Không tìm thấy bác sĩ", 400);
  const [updated] = await db.Schedule.update({ roomId }, { where: { doctorId, workDate } });
  return { updatedSlots: updated };
};

module.exports = {
  checkIn, getTodayBookings, getTodayTickets, createWalkIn, searchPatients, suggestWalkInDoctors, callTicket, callNext, startTicket, finishTicket, markNoShow, autoNoShow, transferTicket, postpone, emergency, cancel,
  getTicket, getDoctorBoard, getTriageList, getMyTickets, getRoomDisplay, getRoomSnapshot, getActiveTicketsForPush,
  listRooms, createRoom, updateRoom, assignRoom,
  // dùng cho test
  etaDetail, loadWalkInCandidates,
  _internal: { isPriorityAge, currentShift, resolveRoom, historyAvgMinutes },
};
