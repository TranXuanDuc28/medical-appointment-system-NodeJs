/**
 * Logic đặt lịch an toàn đồng thời (schema v2).
 *
 * Trạng thái booking (reference_codes.STATUS): S1 = chờ xác nhận email (giữ chỗ có hạn, hold_expires_at),
 * S2 = đã xác nhận, S3 = đã khám/gửi đơn, S4 = đã huỷ / hết hạn giữ chỗ, S5 = đã thanh toán, S6 = chưa thanh toán.
 *
 * Slot "đang bị chiếm" = booking ở S2/S3/S5/S6, hoặc S1 còn trong hạn giữ chỗ.
 * Sức chứa slot = appointment_slots.capacity (>= 1, có CHECK ở DB). KHÔNG còn cột đếm: số chỗ đã giữ = số lịch hẹn đang giữ chỗ, đếm trong giao dịch đã khoá dòng slot.
 *
 * Ràng buộc ở DB (không chỉ ở code): FK ghép (doctor_id, work_date, time_code) -> appointment_slots,
 * UNIQUE(patient_id, work_date, time_code, holder_flag) chặn 1 người giữ 2 lịch cùng giờ.
 *
 * Giao diện với phần còn lại của hệ thống vẫn dùng "date" là chuỗi ms (API cũ); bên trong dùng workDate (DATE).
 */
const logger = require("../utils/logger");
const crypto = require("crypto");
const { Op } = require("sequelize");
const db = require("../models/index");
const { msToDate, dateToMs, todayDate } = require("../utils/dateKey");

const HOLD_MINUTES = Number(process.env.BOOKING_HOLD_MINUTES) || 15;
const { STATUS, statusForCancel } = require("../utils/appointmentStatus");
const ACTIVE_STATUSES = [STATUS.CONFIRMED, STATUS.FULFILLED];
const CANCELLABLE_STATUSES = [STATUS.HELD, STATUS.CONFIRMED];
const GENDER_CODES = new Set(["M", "F", "O"]);
/** Chính sách dời lịch: chỉ dời khi còn ít nhất N giờ trước giờ khám và tối đa M lần (nhân viên có booking:cancel:any không bị giới hạn giờ). */
const envNum = (key, fallback, min) => { const n = Number(process.env[key]); return process.env[key] !== undefined && process.env[key] !== "" && Number.isFinite(n) && n >= min ? n : fallback; };
const RESCHEDULE_MIN_HOURS = envNum("RESCHEDULE_MIN_HOURS", 2, 0);
const MAX_RESCHEDULES = envNum("MAX_RESCHEDULES", 2, 1);
const ACTIVE_VISIT_STATUSES = ["WAITING", "CALLED", "IN_PROGRESS"];
const HOUR_MS = 3600 * 1000;

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const holdDeadline = () => new Date(Date.now() + HOLD_MINUTES * 60 * 1000);
const slotCapacity = (slot) => (Number(slot.maxNumber) > 0 ? Number(slot.maxNumber) : 1);
const slotWhere = ({ doctorId, workDate, timeType }) => ({ doctorId, workDate, timeType });
const apiSlotKey = ({ doctorId, workDate, timeType }) => ({ doctorId, date: dateToMs(workDate), timeType });

const activeWhere = () => ({
  [Op.or]: [
    { status: { [Op.in]: ACTIVE_STATUSES } },
    { status: STATUS.HELD, holdExpiresAt: { [Op.gt]: new Date() } },
  ],
});

const countOccupied = (slotKey, transaction) =>
  db.Appointment.count({ where: { ...slotWhere(slotKey), ...activeWhere() }, transaction });

/** Tình trạng slot suy ra từ số lịch hẹn đang giữ chỗ (không ghi gì vào CSDL). status: 'closed' | 'booked' (hết chỗ) | 'available'. */
const refreshSlot = async (slotKey, transaction) => {
  const slot = await db.Schedule.findOne({ where: slotWhere(slotKey), transaction, raw: false });
  if (!slot) return null;
  const occupied = await countOccupied(slotKey, transaction);
  const capacity = slotCapacity(slot);
  const status = slot.isClosed ? "closed" : occupied >= capacity ? "booked" : "available";
  return { occupied, capacity, status };
};

/** Số lịch hẹn đang giữ chỗ của từng khung giờ của một bác sĩ trong ngày: Map(timeType -> số). Một truy vấn cho cả ngày. */
const occupancyOfDay = async (doctorId, workDate, transaction) => {
  const rows = await db.Appointment.findAll({
    where: { doctorId, workDate, ...activeWhere() }, attributes: ["timeType", [db.sequelize.fn("COUNT", db.sequelize.col("id")), "n"]], group: ["timeType"], raw: true, transaction,
  });
  return new Map(rows.map((r) => [r.timeType, Number(r.n)]));
};

const newTransaction = () =>
  db.sequelize.transaction({
    // READ COMMITTED: sau khi khoá dòng slot, COUNT thấy các booking đã commit của giao dịch trước
    isolationLevel: db.Sequelize.Transaction.ISOLATION_LEVELS.READ_COMMITTED,
  });

const lockSlot = (slotKey, transaction) =>
  db.Schedule.findOne({ where: slotWhere(slotKey), transaction, lock: transaction.LOCK.UPDATE, raw: false });

const clearScheduleCache = async () => {
  try {
    const { clearCachePattern } = require("../utils/redis");
    await clearCachePattern("cache:/api/get_schedule_doctor_by_date*");
  } catch (e) {
    /* cache là tuỳ chọn */
  }
};

const isEmail = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const newTicketCode = () => crypto.randomBytes(4).toString("hex").toUpperCase(); // 8 ký tự, UNIQUE ở DB

/**
 * Tạo booking ở trạng thái S1 (giữ chỗ). Trả về { errCode, errMessage, booking?, slotKey?, ... }.
 * errCode: 0 ok | 1 thiếu/sai tham số | 3 slot không tồn tại | 4 slot đã đầy | 5 trùng lịch |
 *          6 ngày đã qua | 7 email thuộc tài khoản nhân viên | 9 tài khoản đã bị xoá
 */
const createBooking = async (data) => {
  const required = ["email", "doctorId", "timeType", "date", "fullName", "selectedGender", "address"];
  if (!data || required.some((k) => !data[k]) || !isEmail(data.email)) {
    return { errCode: 1, errMessage: "Thiếu hoặc sai tham số đặt lịch!" };
  }
  const slotKey = {
    doctorId: Number(data.doctorId),
    workDate: msToDate(data.date),
    timeType: String(data.timeType),
  };
  if (!Number.isInteger(slotKey.doctorId) || !slotKey.workDate) {
    return { errCode: 1, errMessage: "doctorId hoặc ngày khám không hợp lệ!" };
  }
  if (slotKey.workDate < todayDate()) {
    return { errCode: 6, errMessage: "Không thể đặt lịch cho ngày đã qua!" };
  }

  const email = data.email.trim().toLowerCase();
  const nameParts = String(data.fullName).trim().split(/\s+/);
  const firstName = nameParts.slice(0, -1).join(" ");
  const lastName = nameParts[nameParts.length - 1];
  const gender = GENDER_CODES.has(data.selectedGender) ? data.selectedGender : null;
  const profileFields = {
    fullName: String(data.fullName).trim(),
    gender,
    phoneNumber: data.phoneNumber || null,
    address: data.address || null,
  };

  const t = await newTransaction();
  try {
    // 1. Khoá dòng slot -> các yêu cầu đồng thời cho cùng slot được xếp hàng tuần tự
    const slot = await lockSlot(slotKey, t);
    if (!slot) {
      await t.rollback();
      return { errCode: 3, errMessage: "Khung giờ khám không tồn tại!" };
    }

    // 2. Kiểm tra slot còn mở và còn chỗ
    const occupied = await countOccupied(slotKey, t);
    if (slot.isClosed || occupied >= slotCapacity(slot)) {
      await t.rollback();
      return { errCode: 4, errMessage: "Khung giờ này đã hết chỗ, vui lòng chọn giờ khác!" };
    }

    // 3. Tìm/tạo tài khoản bệnh nhân (kể cả tài khoản đã xoá mềm để không vi phạm UNIQUE email)
    let user = await db.User.findOne({ where: { email }, transaction: t, raw: false, paranoid: false });
    if (user && user.deletedAt) {
      await t.rollback();
      return { errCode: 9, errMessage: "Tài khoản với email này đã bị xoá, vui lòng dùng email khác!" };
    }
    if (user && user.roleId !== "R3") {
      await t.rollback();
      return {
        errCode: 7,
        errMessage: "Email này thuộc tài khoản nhân viên, vui lòng dùng email khác để đặt lịch!",
      };
    }
    if (!user) {
      user = await db.User.create(
        {
          email, roleId: "R3", firstName, lastName,
          phoneNumber: data.phoneNumber || null, address: data.address || null, gender,
          isActive: true, tokenVersion: 0,
        },
        { transaction: t }
      );
    } else if (!user.password) {
      // Chỉ cập nhật hồ sơ khách (chưa có mật khẩu). Tài khoản đã đăng ký KHÔNG bị ghi đè, không đổi vai trò.
      await user.update(
        { firstName, lastName, phoneNumber: data.phoneNumber || null, address: data.address || null, gender },
        { transaction: t }
      );
    }

    // 3b. Hồ sơ người được khám: mỗi tài khoản có đúng 1 hồ sơ SELF (DB đảm bảo UNIQUE)
    let selfLink = await db.AccountPatient.findOne({
      where: { userId: user.id, relationship: "SELF" }, transaction: t, raw: false,
    });
    if (!selfLink) {
      const person = await db.Patient.create(profileFields, { transaction: t });
      selfLink = await db.AccountPatient.create(
        { userId: user.id, patientId: person.id, relationship: "SELF" },
        { transaction: t }
      );
    }
    const profile = { id: selfLink.patientId };

    // 4. Chặn trùng giờ: cùng bệnh nhân không giữ 2 lịch cùng ngày + khung giờ (bất kỳ bác sĩ)
    const clash = await db.Appointment.findOne({
      where: { bookedByUserId: user.id, workDate: slotKey.workDate, timeType: slotKey.timeType, ...activeWhere() },
      transaction: t,
    });
    if (clash) {
      await t.rollback();
      return { errCode: 5, errMessage: "Bạn đã có lịch khám trong khung giờ này!" };
    }

    // 5. Tạo booking giữ chỗ (S1). Token xác nhận chỉ lưu dạng hash; bản gốc chỉ gửi qua email.
    const token = crypto.randomUUID();
    const booking = await db.Appointment.create(
      {
        code: newTicketCode(),
        status: STATUS.HELD,
        doctorId: slotKey.doctorId,
        workDate: slotKey.workDate,
        timeType: slotKey.timeType,
        bookedByUserId: user.id,
        patientId: profile.id,
        source: "ONLINE",
        symptoms: data.symptoms || null,
        confirmTokenHash: sha256(token),
        holdExpiresAt: holdDeadline(),
      },
      { transaction: t }
    );

    const slotState = await refreshSlot(slotKey, t);
    await t.commit();
    await clearScheduleCache();
    return {
      errCode: 0,
      errMessage: "Giữ chỗ thành công, vui lòng xác nhận qua email!",
      booking: { id: booking.id, code: booking.code, token, doctorId: slotKey.doctorId, patientId: user.id },
      slotKey: apiSlotKey(slotKey),
      slotStatus: slotState ? slotState.status : "booked",
      holdMinutes: HOLD_MINUTES,
    };
  } catch (error) {
    try {
      await t.rollback();
    } catch (_) {}
    // DB là chốt chặn cuối: UNIQUE (patient, slot) bị vi phạm khi hai request song song cùng một bệnh nhân
    if (error && error.original && error.original.code === "ER_DUP_ENTRY") {
      return { errCode: 5, errMessage: "Bạn đã có lịch khám trong khung giờ này!" };
    }
    throw error;
  }
};

/** Huỷ booking + nhả slot. Dùng khi gửi email lỗi, hết hạn giữ chỗ hoặc người dùng/bác sĩ huỷ lịch. */
const cancelBookingById = async (bookingId, { actor, force = false, reason = null } = {}) => {
  const t = await newTransaction();
  try {
    const booking = await db.Appointment.findOne({ where: { id: bookingId }, transaction: t, raw: false });
    if (!booking) {
      await t.rollback();
      return { errCode: 2, errMessage: "Không tìm thấy lịch hẹn!" };
    }
    if (!force) {
      const perms = (actor && actor.permissions) || new Set();
      const isOwner = actor && perms.has("booking:cancel:own") && String(booking.bookedByUserId) === String(actor.id);
      const isOwnDoctor = actor && perms.has("booking:cancel:assigned") && String(booking.doctorId) === String(actor.id);
      const isAdmin = perms.has("booking:cancel:any");
      if (!isOwner && !isOwnDoctor && !isAdmin) {
        await t.rollback();
        return { errCode: 403, errMessage: "Bạn không có quyền huỷ lịch hẹn này!" };
      }
    }
    if (!CANCELLABLE_STATUSES.includes(booking.status)) {
      await t.rollback();
      return { errCode: 3, errMessage: "Lịch hẹn ở trạng thái hiện tại không thể huỷ!" };
    }
    // Đã vào hàng đợi (check-in) thì huỷ lịch sẽ để lại vé đang chờ không còn lịch hẹn: phải huỷ vé trước (hệ thống tự huỷ khi đánh vắng mặt: force)
    if (!force && (await db.Visit.count({ where: { bookingId: booking.id, status: { [Op.in]: ACTIVE_VISIT_STATUSES } }, transaction: t }))) {
      await t.rollback();
      return { errCode: 10, errMessage: "Bạn đã check-in và đang trong hàng đợi. Hãy huỷ vé tại mục 'Vé khám của tôi' hoặc báo nhân viên quầy.", reason: "CHECKED_IN" };
    }
    const slotKey = { doctorId: booking.doctorId, workDate: booking.workDate, timeType: booking.timeType };
    await lockSlot(slotKey, t);
    await booking.update({ status: statusForCancel(reason), cancelledAt: new Date(), cancelReason: reason }, { transaction: t });
    await t.commit();
    await clearScheduleCache();
    return { errCode: 0, errMessage: "Huỷ lịch hẹn thành công!", slotKey: apiSlotKey(slotKey) };
  } catch (error) {
    try {
      await t.rollback();
    } catch (_) {}
    throw error;
  }
};

/* ------------------------------ DỜI LỊCH ------------------------------ */

/** Giờ bắt đầu của khung giờ (ms) theo giờ Việt Nam; null nếu không biết khung giờ. */
const slotStartMs = async (workDate, timeType, transaction) => {
  const ts = await db.TimeSlot.findOne({ where: { code: timeType }, attributes: ["startTime"], raw: true, transaction });
  if (!ts || !ts.startTime) return null;
  const ms = new Date(`${String(workDate).slice(0, 10)}T${String(ts.startTime).slice(0, 5)}:00+07:00`).getTime();
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Chính sách huỷ/dời (hàm thuần, dùng cho cả giao diện lẫn kiểm tra phía server).
 * @param {{status:string, rescheduleCount?:number}} booking
 * @param {{hasActiveVisit?:boolean, hasVisit?:boolean, startMs?:number|null, nowMs?:number, staff?:boolean}} ctx  staff = có booking:cancel:any (không bị giới hạn giờ)
 * @returns {{canCancel:boolean, canReschedule:boolean, reason:string|null, rescheduleReason:string|null}}
 */
const changePolicy = (booking, { hasActiveVisit = false, hasVisit = false, startMs = null, nowMs = Date.now(), staff = false } = {}) => {
  const cancelOk = CANCELLABLE_STATUSES.includes(booking.status) && !hasActiveVisit;
  let reason = null;
  if (!CANCELLABLE_STATUSES.includes(booking.status)) reason = "NOT_ACTIVE";
  else if (hasActiveVisit) reason = "CHECKED_IN";

  let rescheduleReason = null;
  if (booking.status !== STATUS.CONFIRMED) rescheduleReason = booking.status === STATUS.HELD ? "NOT_CONFIRMED" : "NOT_ACTIVE";
  else if (hasVisit) rescheduleReason = "CHECKED_IN";
  else if (Number(booking.rescheduleCount || 0) >= MAX_RESCHEDULES) rescheduleReason = "LIMIT_REACHED";
  else if (!staff && startMs !== null && startMs - nowMs < RESCHEDULE_MIN_HOURS * HOUR_MS) rescheduleReason = "TOO_LATE";
  return { canCancel: cancelOk, canReschedule: rescheduleReason === null, reason, rescheduleReason };
};

const RESCHEDULE_MESSAGES = {
  NOT_CONFIRMED: "Lịch hẹn chưa được xác nhận qua email nên chưa dời được.",
  NOT_ACTIVE: "Lịch hẹn ở trạng thái hiện tại không thể dời.",
  CHECKED_IN: "Bạn đã check-in nên không dời lịch được.",
  LIMIT_REACHED: `Mỗi lịch hẹn chỉ được dời tối đa ${MAX_RESCHEDULES} lần.`,
  TOO_LATE: `Chỉ dời được khi còn ít nhất ${RESCHEDULE_MIN_HOURS} giờ trước giờ khám. Nếu không đến được, hãy huỷ lịch và đặt lại.`,
};

/** Gửi email báo dời lịch cho người đặt lịch. Không làm gì nếu chưa cấu hình gửi thư / đang chạy test / thiếu email. */
const emailRescheduled = async ({ booking, fromDate, fromTime, toDate, toTime }) => {
  const { emailEnabled } = require("../utils/rescheduleEmail");
  if (!emailEnabled()) return { sent: false };
  const [user, doctor, labels] = await Promise.all([
    db.User.findOne({ where: { id: booking.bookedByUserId }, attributes: ["email", "firstName", "lastName"], raw: true }),
    db.User.findOne({ where: { id: booking.doctorId }, attributes: ["firstName", "lastName"], raw: true }),
    db.AllCode.findAll({ where: { keyMap: [fromTime, toTime] }, attributes: ["keyMap", "valueVi"], raw: true }),
  ]);
  if (!user || !user.email) return { sent: false };
  const label = (code) => (labels.find((l) => l.keyMap === code) || {}).valueVi || code;
  const dmy = (d) => String(d).slice(0, 10).split("-").reverse().join("/");
  const name = (u) => `${(u && u.firstName) || ""} ${(u && u.lastName) || ""}`.trim();
  return require("./emailServices").sendRescheduleEmail({
    reciverEmail: user.email, patientName: name(user), doctorName: name(doctor), code: booking.code, language: "vi",
    oldTime: `${label(fromTime)} - ${dmy(fromDate)}`, newTime: `${label(toTime)} - ${dmy(toDate)}`,
  });
};

/**
 * Dời lịch hẹn sang khung giờ khác CỦA CÙNG BÁC SĨ (giữ nguyên bác sĩ để đảm bảo liên tục điều trị).
 * Một giao dịch: khoá cả hai slot theo thứ tự cố định (tránh deadlock) rồi kiểm tra chỗ trống.
 * errCode: 0 ok | 1 tham số sai | 2 không thấy | 3 sai trạng thái/chính sách | 4 slot đầy | 5 trùng lịch | 6 giờ đã qua | 403 không quyền | 11 khung giờ mới không tồn tại
 */
const rescheduleBookingById = async (bookingId, { actor, date, timeType } = {}) => {
  const newDate = msToDate(date);
  const newTime = timeType ? String(timeType) : null;
  if (!bookingId || !newDate || !newTime) return { errCode: 1, errMessage: "Thiếu ngày hoặc khung giờ mới!" };
  if (newDate < todayDate()) return { errCode: 6, errMessage: "Không thể dời sang ngày đã qua!" };

  const t = await newTransaction();
  try {
    const booking = await db.Appointment.findOne({ where: { id: bookingId }, transaction: t, lock: t.LOCK.UPDATE, raw: false });
    if (!booking) { await t.rollback(); return { errCode: 2, errMessage: "Không tìm thấy lịch hẹn!" }; }

    const perms = (actor && actor.permissions) || new Set();
    const isOwner = actor && perms.has("booking:cancel:own") && String(booking.bookedByUserId) === String(actor.id);
    const isStaff = perms.has("booking:cancel:any");
    if (!isOwner && !isStaff) { await t.rollback(); return { errCode: 403, errMessage: "Bạn không có quyền dời lịch hẹn này!" }; }

    const oldKey = { doctorId: booking.doctorId, workDate: booking.workDate, timeType: booking.timeType };
    const newKey = { doctorId: booking.doctorId, workDate: newDate, timeType: newTime };
    if (String(oldKey.workDate).slice(0, 10) === newDate && oldKey.timeType === newTime) {
      await t.rollback();
      return { errCode: 1, errMessage: "Khung giờ mới trùng với lịch hiện tại!" };
    }

    const nowMs = Date.now();
    const visits = await db.Visit.findAll({ where: { bookingId: booking.id }, attributes: ["status"], raw: true, transaction: t });
    const oldStart = await slotStartMs(booking.workDate, booking.timeType, t);
    const policy = changePolicy(booking, { hasVisit: visits.some((v) => v.status !== "CANCELLED"), startMs: oldStart, nowMs, staff: isStaff });
    if (!policy.canReschedule) {
      await t.rollback();
      return { errCode: 3, errMessage: RESCHEDULE_MESSAGES[policy.rescheduleReason], reason: policy.rescheduleReason };
    }

    const newStart = await slotStartMs(newDate, newTime, t);
    if (newStart !== null && newStart <= nowMs) { await t.rollback(); return { errCode: 6, errMessage: "Khung giờ mới đã qua, vui lòng chọn giờ khác!" }; }

    // Khoá theo thứ tự (ngày, khung giờ) cố định để hai yêu cầu dời chéo nhau không khoá vòng
    const ordered = [oldKey, newKey].sort((a, b) => `${String(a.workDate).slice(0, 10)}|${a.timeType}`.localeCompare(`${String(b.workDate).slice(0, 10)}|${b.timeType}`));
    let newSlot = null;
    for (const k of ordered) {
      const row = await lockSlot(k, t);
      if (k === newKey) newSlot = row;
    }
    if (!newSlot) { await t.rollback(); return { errCode: 11, errMessage: "Bác sĩ không có khung giờ này!" }; }
    if (newSlot.isClosed || (await countOccupied(newKey, t)) >= slotCapacity(newSlot)) {
      await t.rollback();
      return { errCode: 4, errMessage: "Khung giờ mới đã hết chỗ, vui lòng chọn giờ khác!" };
    }
    const clash = await db.Appointment.findOne({
      where: { bookedByUserId: booking.bookedByUserId, workDate: newDate, timeType: newTime, id: { [Op.ne]: booking.id }, ...activeWhere() },
      transaction: t,
    });
    if (clash) { await t.rollback(); return { errCode: 5, errMessage: "Bạn đã có lịch khám trong khung giờ mới!" }; }

    const fromDate = String(booking.workDate).slice(0, 10);
    const count = Number(booking.rescheduleCount || 0) + 1;
    await booking.update({ workDate: newDate, timeType: newTime, rescheduleCount: count }, { transaction: t });
    await db.AppointmentReschedule.create(
      { appointmentId: booking.id, fromDate, fromTime: oldKey.timeType, toDate: newDate, toTime: newTime, byUserId: actor ? actor.id : null },
      { transaction: t }
    );
    await t.commit();
    await clearScheduleCache();

    // Thông báo trong ứng dụng cho người đặt lịch (best-effort: lỗi gửi không làm hỏng việc dời)
    try {
      const { notify } = require("./notificationService");
      await notify({
        userId: booking.bookedByUserId, type: "APPT_RESCHEDULED", title: "Lịch khám đã được dời",
        body: `Lịch ${booking.code} đã chuyển sang ${newDate.split("-").reverse().join("/")} (${newTime}).`,
        payload: { bookingId: Number(booking.id), code: booking.code, date: newDate, timeType: newTime },
        dedupeKey: `resched:${booking.id}:${count}`,
      });
    } catch (e) {
      logger.error("[Booking] gửi thông báo dời lịch lỗi:", e.message);
    }
    // Email báo dời lịch (best-effort; chỉ khi đã cấu hình gửi thư, không gửi trong test)
    emailRescheduled({ booking, fromDate, fromTime: oldKey.timeType, toDate: newDate, toTime: newTime }).catch((e) => logger.error("[Booking] gửi email dời lịch lỗi:", e.message));
    return {
      errCode: 0, errMessage: "Dời lịch hẹn thành công!", rescheduleCount: count, maxReschedules: MAX_RESCHEDULES,
      from: apiSlotKey(oldKey), to: apiSlotKey(newKey),
    };
  } catch (error) {
    try { await t.rollback(); } catch (_) {}
    if (error && error.original && error.original.code === "ER_DUP_ENTRY") return { errCode: 5, errMessage: "Bạn đã có lịch khám trong khung giờ mới!" };
    throw error;
  }
};

/** Xác nhận email: chỉ chấp nhận khi còn trong thời hạn giữ chỗ. */
const verifyBooking = async ({ token, doctorId }) => {
  if (!token || !doctorId) return { errCode: 1, errMessage: "Missing parameter" };
  const booking = await db.Appointment.findOne({
    where: { doctorId, confirmTokenHash: sha256(token), status: STATUS.HELD },
    raw: false,
  });
  if (!booking) {
    return { errCode: 2, errMessage: "Appointment has been activated or does not exist" };
  }
  if (!booking.holdExpiresAt || booking.holdExpiresAt < new Date()) {
    await cancelBookingById(booking.id, { force: true, reason: "HOLD_EXPIRED" });
    return { errCode: 3, errMessage: "Liên kết xác nhận đã hết hạn, vui lòng đặt lại lịch!" };
  }
  await booking.update({ status: STATUS.CONFIRMED, confirmedAt: new Date(), holdExpiresAt: null });
  return { errCode: 0, errMessage: "Update the appointment succeed" };
};

/** Quét các lịch hẹn HELD quá hạn giữ chỗ -> EXPIRED và nhả slot. Trả về số booking đã nhả. */
const releaseExpiredHolds = async () => {
  const expired = await db.Appointment.findAll({
    where: { status: STATUS.HELD, holdExpiresAt: { [Op.lt]: new Date() } },
    attributes: ["id"],
    raw: true,
  });
  let released = 0;
  for (const b of expired) {
    try {
      const r = await cancelBookingById(b.id, { force: true, reason: "HOLD_EXPIRED" });
      if (r.errCode === 0) released++;
    } catch (e) {
      logger.error("[Booking] Lỗi nhả slot hết hạn", b.id, e.message);
    }
  }
  return released;
};

let sweeperTimer = null;
const startHoldSweeper = (intervalMs = 60 * 1000) => {
  if (sweeperTimer) return;
  sweeperTimer = setInterval(() => {
    releaseExpiredHolds().catch((e) => logger.error("[Booking] sweeper error:", e.message));
  }, intervalMs);
  sweeperTimer.unref();
};

module.exports = {
  HOLD_MINUTES,
  createBooking,
  cancelBookingById,
  rescheduleBookingById,
  changePolicy,
  slotStartMs,
  RESCHEDULE_MIN_HOURS,
  MAX_RESCHEDULES,
  verifyBooking,
  releaseExpiredHolds,
  startHoldSweeper,
  refreshSlot,
  occupancyOfDay,
  sha256,
};
