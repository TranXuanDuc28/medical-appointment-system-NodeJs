/**
 * DỮ LIỆU MÔ PHỎNG cho màn hình "Độ chính xác ETA" và "Đánh giá" (để demo/chụp hình khi chưa có ca khám thật).
 *
 *   node scripts/seed-sim-metrics.js                  # xem trước (không ghi gì)
 *   node scripts/seed-sim-metrics.js --yes            # ghi thật
 *   node scripts/seed-sim-metrics.js --yes --seed=7 --feedback-rate=0.5
 *   node scripts/seed-sim-metrics.js --purge --yes    # xoá đúng dữ liệu do script này tạo
 *
 * Chỉ gắn vào các lượt khám ĐÃ HOÀN THÀNH do scripts/seed-history.js tạo (lịch hẹn mã HS…, vốn đã là dữ liệu tổng hợp).
 * KHÔNG đụng ca khám thật. Tạo:
 *   ai_predictions : ETA mô phỏng cho từng lượt (thời gian chờ thực tế + nhiễu tăng theo thời gian chờ); số người đứng trước, mốc "TB lịch sử × số người"
 *                    và mốc "15'/người" được TÍNH THẬT từ dữ liệu. Không gán phiên bản mô hình ML nào.
 *   visit_feedback : đánh giá mô phỏng của một phần lượt khám đặt lịch (điểm giảm khi chờ lâu), mọi dòng có comment bắt đầu bằng "[mô phỏng]".
 *
 * TRUNG THỰC: đây KHÔNG phải số đo của hệ thống. Đặc biệt cột ETA được sinh ra từ chính thời gian chờ thực tế nên đẹp một cách giả tạo.
 * Màn hình tự hiện cảnh báo "x ca là dữ liệu mô phỏng" khi có dòng này. KHÔNG đưa vào báo cáo như kết quả đánh giá mô hình.
 * Đánh dấu: ai_predictions.features.simulated = true; visit_feedback.comment bắt đầu bằng "[mô phỏng]".
 */
require("dotenv").config({ quiet: true });
const db = require("../src/models");

const arg = (name, def) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? Number(a.split("=")[1]) : def;
};
const YES = process.argv.includes("--yes");
const PURGE = process.argv.includes("--purge");
const SEED = arg("seed", 20261206);
const FEEDBACK_RATE = Math.min(1, Math.max(0, arg("feedback-rate", 0.45)));
const SIM_TAG = "[mô phỏng]";

// Bộ sinh số ngẫu nhiên có hạt giống (mulberry32) + chuẩn Box-Muller: kết quả lặp lại được
let state = SEED >>> 0;
const rnd = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const gauss = (sd) => sd * Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round2 = (v) => Math.round(v * 100) / 100;
const pick = (a) => a[Math.floor(rnd() * a.length)];
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);

const Q = db.Sequelize.QueryTypes.SELECT;
const query = (sql, r) => db.sequelize.query(sql, { replacements: r, type: Q });

const COMMENTS = {
  good: ["Bác sĩ tận tình, khám kỹ.", "Quy trình nhanh gọn.", "Nhân viên thân thiện, dễ làm theo.", "Hài lòng với thời gian chờ."],
  mid: ["Tạm ổn, mong giảm bớt thời gian chờ.", "Khám tốt nhưng phải chờ hơi lâu."],
  bad: ["Chờ quá lâu so với dự kiến.", "Số thứ tự báo sai giờ, phải chờ thêm nhiều.", "Cần cải thiện việc gọi số."],
};

/** Các lượt khám đã xong của dữ liệu seed-history, cùng thời gian chờ/khám thực tế (phút). */
const loadVisits = async () => {
  const rows = await query(
    `SELECT v.id, v.doctor_id AS doctorId, DATE_FORMAT(v.visit_date, '%Y-%m-%d') AS day, v.check_in_at AS checkIn, v.started_at AS startedAt,
            v.finished_at AS finishedAt, a.booked_by_user_id AS ownerId,
            (SELECT COUNT(*) FROM ai_predictions p WHERE p.visit_id = v.id) AS hasPred,
            (SELECT COUNT(*) FROM visit_feedback f WHERE f.visit_id = v.id) AS hasFb
       FROM visits v JOIN appointments a ON a.id = v.appointment_id
      WHERE a.code LIKE 'HS%' AND v.status = 'COMPLETED' AND v.check_in_at IS NOT NULL AND v.started_at IS NOT NULL AND v.finished_at IS NOT NULL
      ORDER BY v.doctor_id, v.visit_date, v.check_in_at`
  );
  return rows.map((r) => ({
    ...r, id: Number(r.id), doctorId: Number(r.doctorId), ownerId: r.ownerId ? Number(r.ownerId) : null,
    checkInMs: new Date(r.checkIn).getTime(), startMs: new Date(r.startedAt).getTime(),
    wait: Math.max((new Date(r.startedAt) - new Date(r.checkIn)) / 60000, 0),
    dur: Math.max((new Date(r.finishedAt) - new Date(r.startedAt)) / 60000, 0),
  }));
};

/** Dựng dòng ai_predictions + visit_feedback cho từng lượt (hàm thuần theo hạt giống). */
const plan = (visits) => {
  const preds = [], fbs = [];
  const groups = new Map();
  for (const v of visits) { const k = `${v.doctorId}|${v.day}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(v); }
  const avgDur = new Map();
  for (const [doctorId, g] of Object.entries(visits.reduce((m, v) => ((m[v.doctorId] = m[v.doctorId] || []).push(v), m), {}))) {
    avgDur.set(Number(doctorId), mean(g.filter((v) => v.dur >= 1 / 60).map((v) => v.dur)) || 15);
  }
  for (const g of groups.values()) {
    for (const v of g) {
      // Số người còn chờ/đang khám lúc v vào hàng = những người vào hàng trước v mà chưa bắt đầu khám tại thời điểm đó
      const ahead = g.filter((o) => o.id !== v.id && o.checkInMs < v.checkInMs && o.startMs > v.checkInMs).length;
      const avg = avgDur.get(v.doctorId);
      if (!v.hasPred) {
        const sd = 1.5 + 0.35 * Math.sqrt(v.wait);
        preds.push({
          visitId: v.id,
          predictedDurationMin: round2(Math.max(1, v.dur + gauss(2))),
          predictedWaitMin: round2(Math.max(0, v.wait + 0.5 + gauss(sd))),
          actualDurationMin: round2(v.dur), actualWaitMin: round2(v.wait),
          createdAt: new Date(v.checkInMs),
          features: { simulated: true, basis: "history", model_version: null, ahead_count: ahead, in_service_count: 0, p10_min: null, p90_min: null,
            baseline_duration_min: round2(avg), baseline_wait_min: Math.round(ahead * avg), const15_wait_min: ahead * 15 },
        });
      }
      if (!v.hasFb && v.ownerId && rnd() < FEEDBACK_RATE) {
        const rating = clamp(Math.round(4.5 - 0.035 * v.wait + gauss(0.8)), 1, 5);
        const bucket = rating >= 4 ? "good" : rating === 3 ? "mid" : "bad";
        fbs.push({
          visitId: v.id, userId: v.ownerId, doctorId: v.doctorId, rating,
          waitRating: rnd() < 0.85 ? clamp(Math.round(4.7 - 0.06 * v.wait + gauss(0.8)), 1, 5) : null,
          doctorRating: rnd() < 0.8 ? clamp(Math.round(4.5 + gauss(0.7)), 1, 5) : null,
          comment: rnd() < 0.5 ? `${SIM_TAG} ${pick(COMMENTS[bucket])}` : SIM_TAG,
        });
      }
    }
  }
  return { preds, fbs };
};

const purge = async () => {
  const [{ p }] = await query("SELECT COUNT(*) p FROM ai_predictions WHERE JSON_EXTRACT(features, '$.simulated') = true");
  const [{ f }] = await query("SELECT COUNT(*) f FROM visit_feedback WHERE comment LIKE ?", [`${SIM_TAG}%`]);
  console.log(`Sẽ xoá: ${p} dự đoán ETA mô phỏng, ${f} đánh giá mô phỏng.`);
  if (!YES) { console.log("(Xem trước. Thêm --yes để xoá thật.)"); return; }
  await db.sequelize.query("DELETE FROM ai_predictions WHERE JSON_EXTRACT(features, '$.simulated') = true");
  await db.sequelize.query("DELETE FROM visit_feedback WHERE comment LIKE ?", { replacements: [`${SIM_TAG}%`] });
  console.log("✅ Đã xoá dữ liệu mô phỏng.");
};

const main = async () => {
  console.log(`CSDL: ${process.env.DB_DATABASE_NAME} @ ${process.env.DB_HOST}:${process.env.DB_PORT}`);
  if (PURGE) return purge();
  const visits = await loadVisits();
  if (!visits.length) {
    console.log("Không có lượt khám lịch sử (mã HS…) đã hoàn thành. Chạy trước: node scripts/seed-history.js --yes");
    return;
  }
  const { preds, fbs } = plan(visits);
  const avgOf = (a, k) => round2(mean(a.map((x) => x[k])));
  console.log(`Lượt khám lịch sử đủ điều kiện: ${visits.length}`);
  console.log(`Sẽ tạo: ${preds.length} dự đoán ETA mô phỏng (sai số TB ${round2(mean(preds.map((p) => Math.abs(p.predictedWaitMin - p.actualWaitMin))))} phút), ${fbs.length} đánh giá mô phỏng (điểm TB ${avgOf(fbs, "rating")}).`);
  if (!YES) { console.log("(Xem trước. Thêm --yes để ghi thật; --purge --yes để xoá sau này.)"); return; }
  await db.sequelize.transaction(async (t) => {
    for (let i = 0; i < preds.length; i += 500) {
      await db.AiPrediction.bulkCreate(preds.slice(i, i + 500).map((p) => ({ ticketId: p.visitId, modelVersionId: null, ...p, visitId: undefined })), { transaction: t });
    }
    for (let i = 0; i < fbs.length; i += 500) await db.VisitFeedback.bulkCreate(fbs.slice(i, i + 500), { transaction: t });
  });
  console.log(`✅ Đã ghi ${preds.length} dự đoán + ${fbs.length} đánh giá MÔ PHỎNG. Xoá sau này: node scripts/seed-sim-metrics.js --purge --yes`);
};

if (require.main === module) {
  main().then(() => db.sequelize.close()).catch((e) => { console.error("❌", e.message); db.sequelize.close().finally(() => process.exit(1)); });
}
module.exports = { plan, SIM_TAG };
