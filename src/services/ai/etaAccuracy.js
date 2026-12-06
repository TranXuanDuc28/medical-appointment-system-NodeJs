/**
 * ĐỘ CHÍNH XÁC ETA (thời gian chờ dự kiến) so với thời gian chờ THỰC TẾ, cho màn hình Điều phối / Quản trị.
 *
 * Nguồn: bảng ai_predictions. Mỗi vé được ghi ETA lúc vào hàng (predicted_wait_min + 2 mốc so sánh trong `features`)
 * và điền thời gian chờ thực tế khi bắt đầu khám (actual_wait_min = started_at - check_in_at).
 *
 * Ba cách ước tính được đặt cạnh nhau, cùng đo trên MỘT tập ca:
 *   eta      : ETA hệ thống hiển thị cho bệnh nhân (có ML nếu AI Service chạy, nếu không thì trung bình lịch sử/mặc định)
 *   baseline : số người phía trước × trung bình thực tế của bác sĩ
 *   const15  : số người phía trước × 15 phút cố định (cách làm thủ công)
 *
 * Sai số = dự đoán − thực tế. Dương => báo lâu hơn thực tế (bệnh nhân được vào sớm hơn dự kiến); âm => báo ngắn hơn (khó chịu hơn).
 */
const db = require("../../models/index");
const { parseRange } = require("../queue/queueAnalytics");

const Q = db.Sequelize.QueryTypes.SELECT;
const round1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const pctOf = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const gain = (base, model) => (base && model !== null && base > 0 ? Math.round(((base - model) / base) * 1000) / 10 : null);
const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** Mốc sai số (phút) cho biểu đồ phân bố: nhãn + khoảng [lo, hi). */
const BUCKETS = [
  { key: "lt-10", label: "Báo ngắn hơn > 10'", lo: -Infinity, hi: -10 },
  { key: "-10..-5", label: "Ngắn hơn 5–10'", lo: -10, hi: -5 },
  { key: "-5..-2", label: "Ngắn hơn 2–5'", lo: -5, hi: -2 },
  { key: "-2..2", label: "Sai lệch ≤ 2'", lo: -2, hi: 2 },
  { key: "2..5", label: "Lâu hơn 2–5'", lo: 2, hi: 5 },
  { key: "5..10", label: "Lâu hơn 5–10'", lo: 5, hi: 10 },
  { key: "gt10", label: "Báo lâu hơn > 10'", lo: 10, hi: Infinity },
];

/** Chỉ số của một cách ước tính trên các cặp [dự đoán, thực tế]. */
const methodStats = (pairs) => {
  const errs = pairs.map(([p, a]) => p - a);
  const abs = errs.map(Math.abs);
  return {
    mae: round1(mean(abs)),
    bias: round1(mean(errs)),
    within5Pct: pctOf(abs.filter((e) => e <= 5).length, abs.length),
    within10Pct: pctOf(abs.filter((e) => e <= 10).length, abs.length),
  };
};

const group = (rows, keyFn) => {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
};

/** Gom 3 cách ước tính trên một tập dòng; baseline/const15 chỉ tính trên các dòng có đủ giá trị. */
const compare = (rows) => {
  const act = (r) => r.actual;
  const eta = methodStats(rows.map((r) => [r.eta, act(r)]));
  const bRows = rows.filter((r) => r.baseline !== null);
  const cRows = rows.filter((r) => r.const15 !== null);
  const baseline = methodStats(bRows.map((r) => [r.baseline, act(r)]));
  const const15 = methodStats(cRows.map((r) => [r.const15, act(r)]));
  // So cùng một tập ca (có đủ cả ba) để phần trăm cải thiện không bị lệch do thiếu dữ liệu
  const both = rows.filter((r) => r.baseline !== null && r.const15 !== null);
  const rawMae = (pairs) => mean(pairs.map(([p, a]) => Math.abs(p - a))); // không làm tròn để phần trăm cải thiện chính xác
  const etaBoth = rawMae(both.map((r) => [r.eta, act(r)]));
  return {
    n: rows.length,
    eta, baseline, const15,
    improvementVsBaselinePct: gain(rawMae(both.map((r) => [r.baseline, act(r)])), etaBoth),
    improvementVsConst15Pct: gain(rawMae(both.map((r) => [r.const15, act(r)])), etaBoth),
  };
};

const aheadBand = (n) => (n === null ? "unknown" : n === 0 ? "0" : n <= 2 ? "1-2" : n <= 5 ? "3-5" : "6+");
const AHEAD_ORDER = ["0", "1-2", "3-5", "6+", "unknown"];

/**
 * Hàm thuần: nhận các dòng đã chuẩn hoá {date, doctorId, eta, actual, baseline, const15, basis, ahead}
 * và trả về toàn bộ số liệu màn hình. Tách riêng để test không cần DB.
 */
const summarize = (rows, { sampleLimit = 80 } = {}) => {
  const overall = compare(rows);

  const byDay = [...group(rows, (r) => r.date).entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, g]) => {
      const c = compare(g);
      return { date, n: c.n, etaMae: c.eta.mae, baselineMae: c.baseline.mae, const15Mae: c.const15.mae };
    });

  const byBasis = [...group(rows, (r) => r.basis || "unknown").entries()].map(([basis, g]) => {
    const c = compare(g);
    return { basis, n: c.n, etaMae: c.eta.mae, bias: c.eta.bias, baselineMae: c.baseline.mae, const15Mae: c.const15.mae };
  });

  // Vé đứng đầu hàng gần như luôn "đoán đúng" nên tách theo số người phía trước để không tự khen quá lời
  const byAhead = AHEAD_ORDER.map((band) => ({ band, g: rows.filter((r) => aheadBand(r.ahead) === band) }))
    .filter((x) => x.g.length)
    .map(({ band, g }) => {
      const c = compare(g);
      return { band, n: c.n, etaMae: c.eta.mae, bias: c.eta.bias, baselineMae: c.baseline.mae, const15Mae: c.const15.mae, avgActualWaitMin: round1(mean(g.map((r) => r.actual))) };
    });

  const byDoctor = [...group(rows, (r) => r.doctorId).entries()]
    .map(([doctorId, g]) => {
      const c = compare(g);
      return { doctorId: Number(doctorId), n: c.n, etaMae: c.eta.mae, bias: c.eta.bias, within5Pct: c.eta.within5Pct, baselineMae: c.baseline.mae, const15Mae: c.const15.mae };
    })
    .sort((a, b) => b.n - a.n)
    .slice(0, 30);

  const errors = rows.map((r) => r.eta - r.actual);
  const histogram = BUCKETS.map((b) => ({
    key: b.key, label: b.label,
    count: errors.filter((e) => e >= b.lo && e < b.hi).length,
  }));

  // Điểm mới nhất để vẽ "dự đoán – thực tế" (đường chéo = hoàn hảo)
  const samples = [...rows].sort((a, b) => b.id - a.id).slice(0, sampleLimit)
    .map((r) => ({ eta: round1(r.eta), actual: round1(r.actual), ahead: r.ahead }));

  // Dòng do scripts/seed-sim-metrics.js sinh ra (đánh dấu features.simulated): báo để màn hình cảnh báo, không lẫn với số đo thật
  const simulated = rows.filter((r) => r.simulated).length;
  return { overall, simulated, byDay, byBasis, byAhead, byDoctor, histogram, samples };
};

/** Đọc các ca đã khám xong trong khoảng ngày có đủ ETA lúc vào hàng + thời gian chờ thực tế. */
const loadRows = async (from, to) => {
  const raw = await db.sequelize.query(
    `SELECT ap.id, ap.predicted_wait_min AS eta, ap.actual_wait_min AS actual, ap.features,
            DATE_FORMAT(v.visit_date, '%Y-%m-%d') AS date, v.doctor_id AS doctorId
       FROM ai_predictions ap
       JOIN visits v ON v.id = ap.visit_id
      WHERE v.visit_date BETWEEN ? AND ?
        AND ap.predicted_wait_min IS NOT NULL AND ap.actual_wait_min IS NOT NULL
      ORDER BY ap.id DESC LIMIT 20000`,
    { replacements: [from, to], type: Q }
  );
  return raw
    .map((r) => {
      const f = (typeof r.features === "string" ? safeParse(r.features) : r.features) || {};
      return {
        id: Number(r.id), date: r.date, doctorId: Number(r.doctorId),
        eta: num(r.eta), actual: num(r.actual),
        baseline: num(f.baseline_wait_min), const15: num(f.const15_wait_min),
        basis: f.basis || null, ahead: num(f.ahead_count), simulated: f.simulated === true,
      };
    })
    .filter((r) => r.eta !== null && r.actual !== null);
};

const safeParse = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };

/** GET /api/queue/eta-accuracy?from=&to= (mặc định 14 ngày gần nhất, tối đa 92 ngày) */
const getEtaAccuracy = async ({ from, to } = {}) => {
  const { todayDate } = require("../../utils/dateKey");
  let f = from;
  if (!from && !to) f = new Date(Date.now() - 13 * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  const range = parseRange(f, to || todayDate());
  const rows = await loadRows(range.from, range.to);
  const data = summarize(rows);

  const ids = data.byDoctor.map((d) => d.doctorId);
  const names = ids.length ? await db.sequelize.query("SELECT id, first_name AS firstName, last_name AS lastName FROM users WHERE id IN (?)", { replacements: [ids], type: Q }) : [];
  const nameOf = new Map(names.map((u) => [Number(u.id), `${u.firstName || ""} ${u.lastName || ""}`.trim()]));
  data.byDoctor = data.byDoctor.map((d) => ({ ...d, name: nameOf.get(d.doctorId) || null }));

  return {
    from: range.from, to: range.to, days: range.days, ...data,
    note: "Chỉ gồm ca đã khám xong. Thời gian chờ thực tế = từ lúc vào hàng đến lúc bắt đầu khám. Sai số = dự đoán − thực tế (dương: báo lâu hơn thực tế). Cần vài chục ca trở lên để kết luận.",
  };
};

module.exports = { getEtaAccuracy, summarize, methodStats, BUCKETS, aheadBand };
