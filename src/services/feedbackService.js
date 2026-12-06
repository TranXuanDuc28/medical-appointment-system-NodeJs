/**
 * ĐÁNH GIÁ SAU KHÁM.
 *  - submit      : người đặt lịch đánh giá lượt khám ĐÃ HOÀN THÀNH của mình (một lần, không sửa).
 *  - listPending : các lượt khám đã xong gần đây của tôi mà chưa đánh giá (để giao diện nhắc).
 *  - getSummary  : tổng hợp cho quản trị/điều phối: điểm TB, phân bố, theo ngày, theo bác sĩ, theo thời gian chờ thực tế, góp ý mới nhất.
 *
 * Chỉ người ĐẶT LỊCH của lượt khám mới đánh giá được. Bệnh nhân vãng lai không có tài khoản nên không có đánh giá (không bịa người gửi).
 */
const db = require("../models/index");
const { QueueError } = require("./queue/queueRules");
const { parseRange } = require("./queue/queueAnalytics");

const Q = db.Sequelize.QueryTypes.SELECT;
const query = (sql, replacements) => db.sequelize.query(sql, { replacements, type: Q });
const round1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const round2 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const pctOf = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

const PENDING_DAYS = 30;
const MIN_DOCTOR_N = 3; // dưới ngưỡng này điểm TB của bác sĩ chưa đáng tin: vẫn trả về nhưng đánh dấu `reliable: false`
const COMMENT_MAX = 1000;

const bad = (message) => new QueueError("BAD_REQUEST", message, 400);
/** 1..5 nguyên; `required=false` cho phép bỏ trống (null). */
const score = (v, label, required) => {
  if (v === undefined || v === null || v === "") {
    if (required) throw bad(`Cần chấm điểm ${label} từ 1 đến 5`);
    return null;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw bad(`Điểm ${label} phải là số nguyên từ 1 đến 5`);
  return n;
};

const isDuplicate = (e) => e && (e.name === "SequelizeUniqueConstraintError" || (e.parent && e.parent.code === "ER_DUP_ENTRY"));

const submit = async ({ userId, visitId, rating, waitRating, doctorRating, comment }) => {
  const vid = Number(visitId);
  if (!Number.isInteger(vid) || vid <= 0) throw bad("Thiếu mã lượt khám");
  const r = score(rating, "chung", true);
  const w = score(waitRating, "thời gian chờ", false);
  const d = score(doctorRating, "bác sĩ", false);
  let text = comment === undefined || comment === null ? "" : String(comment).trim();
  if (text.length > COMMENT_MAX) throw bad(`Góp ý tối đa ${COMMENT_MAX} ký tự`);
  if (!text) text = null;

  const [v] = await query(
    `SELECT v.id, v.status, v.doctor_id AS doctorId, a.booked_by_user_id AS ownerId
       FROM visits v LEFT JOIN appointments a ON a.id = v.appointment_id WHERE v.id = ?`,
    [vid]
  );
  if (!v) throw new QueueError("NOT_FOUND", "Không tìm thấy lượt khám", 404);
  if (!v.ownerId || Number(v.ownerId) !== Number(userId)) throw new QueueError("NOT_OWNER", "Bạn chỉ đánh giá được lượt khám của chính mình", 403);
  if (v.status !== "COMPLETED") throw new QueueError("NOT_COMPLETED", "Chỉ đánh giá được sau khi khám xong", 409);

  try {
    const row = await db.VisitFeedback.create({ visitId: vid, userId, doctorId: v.doctorId, rating: r, waitRating: w, doctorRating: d, comment: text });
    return { id: Number(row.id), visitId: vid, rating: r, waitRating: w, doctorRating: d, comment: text };
  } catch (e) {
    if (isDuplicate(e)) throw new QueueError("ALREADY", "Bạn đã đánh giá lượt khám này rồi", 409);
    throw e;
  }
};

/**
 * Mời đánh giá ngay khi khám xong: thông báo trong ứng dụng (+ push nếu có thiết bị) cho NGƯỜI ĐẶT LỊCH.
 * Bệnh nhân vãng lai không có tài khoản => không gửi. dedupeKey theo lượt khám nên gọi lại không gửi trùng.
 * @returns {Promise<{sent:boolean, reason?:string}>}
 */
const inviteAfterVisit = async (visitId) => {
  const [v] = await query(
    `SELECT v.id, v.status, a.booked_by_user_id AS ownerId, f.id AS feedbackId
       FROM visits v JOIN appointments a ON a.id = v.appointment_id LEFT JOIN visit_feedback f ON f.visit_id = v.id WHERE v.id = ?`,
    [Number(visitId)]
  );
  if (!v || !v.ownerId) return { sent: false, reason: "NO_OWNER" };
  if (v.status !== "COMPLETED") return { sent: false, reason: "NOT_COMPLETED" };
  if (v.feedbackId) return { sent: false, reason: "ALREADY" };
  const { notify } = require("./notificationService");
  const r = await notify({
    userId: v.ownerId, type: "FEEDBACK_INVITE", title: "Mời đánh giá lần khám",
    body: "Cảm ơn bạn đã khám tại Life Care. Hãy dành 30 giây đánh giá để chúng tôi phục vụ tốt hơn.",
    payload: { visitId: Number(v.id), link: "/ve-kham" }, dedupeKey: `feedback-invite:${v.id}`,
  });
  return r.sent ? { sent: true } : { sent: false, reason: "DUPLICATE" };
};

const listPending = async ({ userId, days = PENDING_DAYS }) => {
  const rows = await query(
    `SELECT v.id, v.display_no AS displayNo, DATE_FORMAT(v.visit_date, '%Y-%m-%d') AS visitDate, v.finished_at AS finishedAt,
            u.first_name AS dFirst, u.last_name AS dLast, r.name AS roomName
       FROM visits v
       JOIN appointments a ON a.id = v.appointment_id
       LEFT JOIN users u ON u.id = v.doctor_id
       LEFT JOIN rooms r ON r.id = v.room_id
       LEFT JOIN visit_feedback f ON f.visit_id = v.id
      WHERE a.booked_by_user_id = ? AND v.status = 'COMPLETED' AND f.id IS NULL
        AND v.visit_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
      ORDER BY v.finished_at DESC LIMIT 20`,
    [userId, Math.max(1, Math.min(Number(days) || PENDING_DAYS, 365))]
  );
  return rows.map((x) => ({
    visitId: Number(x.id), displayNo: x.displayNo, visitDate: x.visitDate, finishedAt: x.finishedAt,
    doctorName: `${x.dFirst || ""} ${x.dLast || ""}`.trim() || null, roomName: x.roomName || null,
  }));
};

/* ------------------------------ tổng hợp (hàm thuần, test không cần DB) ------------------------------ */
const WAIT_BANDS = [
  { key: "<=10", label: "Chờ ≤ 10'", lo: -Infinity, hi: 10 },
  { key: "10-20", label: "Chờ 10–20'", lo: 10, hi: 20 },
  { key: "20-40", label: "Chờ 20–40'", lo: 20, hi: 40 },
  { key: ">40", label: "Chờ > 40'", lo: 40, hi: Infinity },
];

const avgOf = (rows, key) => round2(mean(rows.map((r) => r[key]).filter((v) => v !== null && v !== undefined)));

/**
 * rows: {id, date, doctorId, rating, waitRating, doctorRating, comment, actualWaitMin}
 * eligible: số lượt khám đã xong của người đặt lịch trong kỳ (mẫu số của tỉ lệ phản hồi)
 */
const summarize = (rows, { eligible = null, commentLimit = 20 } = {}) => {
  const n = rows.length;
  const distribution = [1, 2, 3, 4, 5].map((s) => ({ score: s, count: rows.filter((r) => r.rating === s).length }));
  const group = (keyFn) => {
    const m = new Map();
    for (const r of rows) { const k = keyFn(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
    return m;
  };
  const byDay = [...group((r) => r.date).entries()].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, g]) => ({ date, n: g.length, avgRating: avgOf(g, "rating") }));
  const byDoctor = [...group((r) => r.doctorId).entries()].map(([doctorId, g]) => ({
    doctorId: Number(doctorId), n: g.length, avgRating: avgOf(g, "rating"), avgDoctorRating: avgOf(g, "doctorRating"),
    avgWaitRating: avgOf(g, "waitRating"), reliable: g.length >= MIN_DOCTOR_N,
  })).sort((a, b) => b.n - a.n).slice(0, 30);
  // Có phải chờ lâu thì chấm thấp hơn? Đặt cạnh nhau để quản trị thấy tác động của hàng đợi
  const byWait = WAIT_BANDS.map((b) => {
    const g = rows.filter((r) => r.actualWaitMin !== null && r.actualWaitMin !== undefined && r.actualWaitMin >= b.lo && r.actualWaitMin < b.hi);
    return { key: b.key, label: b.label, n: g.length, avgRating: avgOf(g, "rating"), avgWaitRating: avgOf(g, "waitRating") };
  });
  const comments = [...rows].filter((r) => r.comment).sort((a, b) => b.id - a.id).slice(0, commentLimit)
    .map((r) => ({ id: r.id, date: r.date, doctorId: r.doctorId, rating: r.rating, comment: r.comment }));
  return {
    n,
    avgRating: avgOf(rows, "rating"), avgWaitRating: avgOf(rows, "waitRating"), avgDoctorRating: avgOf(rows, "doctorRating"),
    satisfiedPct: pctOf(rows.filter((r) => r.rating >= 4).length, n),
    unsatisfiedPct: pctOf(rows.filter((r) => r.rating <= 2).length, n),
    eligible, responseRatePct: eligible ? pctOf(n, eligible) : null,
    // Đánh giá do scripts/seed-sim-metrics.js sinh ra (comment bắt đầu "[mô phỏng]"): báo để màn hình cảnh báo
    simulated: rows.filter((r) => typeof r.comment === "string" && r.comment.startsWith("[mô phỏng]")).length,
    distribution, byDay, byDoctor, byWait, comments,
  };
};

const getSummary = async ({ from, to } = {}) => {
  const { todayDate } = require("../utils/dateKey");
  const f = !from && !to ? new Date(Date.now() - 29 * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }) : from;
  const range = parseRange(f, to || todayDate());
  const raw = await query(
    `SELECT f.id, DATE_FORMAT(v.visit_date, '%Y-%m-%d') AS date, f.doctor_id AS doctorId, f.rating, f.wait_rating AS waitRating,
            f.doctor_rating AS doctorRating, f.comment,
            CASE WHEN v.started_at IS NOT NULL AND v.check_in_at IS NOT NULL THEN TIMESTAMPDIFF(SECOND, v.check_in_at, v.started_at) / 60 END AS actualWaitMin
       FROM visit_feedback f JOIN visits v ON v.id = f.visit_id
      WHERE v.visit_date BETWEEN ? AND ? ORDER BY f.id DESC LIMIT 20000`,
    [range.from, range.to]
  );
  const rows = raw.map((r) => ({
    id: Number(r.id), date: r.date, doctorId: Number(r.doctorId), rating: Number(r.rating),
    waitRating: r.waitRating === null ? null : Number(r.waitRating), doctorRating: r.doctorRating === null ? null : Number(r.doctorRating),
    comment: r.comment || null, actualWaitMin: r.actualWaitMin === null ? null : Number(r.actualWaitMin),
  }));
  const [el] = await query(
    `SELECT COUNT(*) AS c FROM visits v JOIN appointments a ON a.id = v.appointment_id
      WHERE v.status = 'COMPLETED' AND v.visit_date BETWEEN ? AND ?`,
    [range.from, range.to]
  );
  const data = summarize(rows, { eligible: Number(el.c) || 0 });
  const ids = data.byDoctor.map((d) => d.doctorId);
  const names = ids.length ? await query("SELECT id, first_name AS firstName, last_name AS lastName FROM users WHERE id IN (?)", [ids]) : [];
  const nameOf = new Map(names.map((u) => [Number(u.id), `${u.firstName || ""} ${u.lastName || ""}`.trim()]));
  data.byDoctor = data.byDoctor.map((d) => ({ ...d, name: nameOf.get(d.doctorId) || null }));
  data.comments = data.comments.map((c) => ({ ...c, doctorName: nameOf.get(c.doctorId) || null }));
  return {
    from: range.from, to: range.to, days: range.days, ...data,
    note: `Chỉ gồm lượt khám đặt lịch đã hoàn thành (bệnh nhân vãng lai không có tài khoản nên không đánh giá được). Điểm TB của bác sĩ có dưới ${MIN_DOCTOR_N} đánh giá chưa đáng tin.`,
  };
};

module.exports = { submit, listPending, inviteAfterVisit, getSummary, summarize, WAIT_BANDS, MIN_DOCTOR_N };
