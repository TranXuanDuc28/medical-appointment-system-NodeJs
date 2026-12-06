/**
 * CẤU HÌNH VẬN HÀNH (v3 pha 6a): các tham số hàng đợi chỉnh được từ giao diện quản trị, lưu ở app_settings.
 *  - Mặc định nằm trong queueRules.CONFIG_DEFAULTS (lấy từ biến môi trường nếu có); dòng trong app_settings chỉ GHI ĐÈ.
 *  - Sau khi lưu, giá trị có hiệu lực ngay trong tiến trình này (CONFIG là đối tượng sống); các tiến trình khác nạp lại mỗi REFRESH_MS.
 *  - Mọi giá trị là số nguyên trong khoảng cho phép; riêng ngưỡng nhiệt: đỏ phải lớn hơn vàng.
 */
const logger = require("../utils/logger");
const db = require("../models");
const { CONFIG, CONFIG_DEFAULTS, applyConfig, QueueError } = require("./queue/queueRules");

const REFRESH_MS = 30 * 1000;

/** Khai báo từng tham số: nhãn tiếng Việt, đơn vị, khoảng cho phép, giải thích. */
const DEFINITIONS = [
  { key: "AUTO_NOSHOW_MIN", label: "Tự đánh vắng mặt sau", unit: "phút", min: 1, max: 120, help: "Ca đã gọi mà không ai xử lý quá số phút này sẽ tự đánh vắng mặt" },
  { key: "MAX_CALLS", label: "Số lần gọi tối đa", unit: "lần", min: 1, max: 10, help: "Phải gọi đủ số lần này mới được đánh vắng mặt" },
  { key: "MAX_POSTPONE", label: "Số lần được dời lượt", unit: "lần", min: 0, max: 10, help: "Mỗi bệnh nhân được xin dời lượt tối đa bấy nhiêu lần" },
  { key: "POSTPONE_AHEAD", label: "Nhường khi dời lượt", unit: "người", min: 1, max: 10, help: "Mỗi lần dời, nhường cho bấy nhiêu người đứng sau" },
  { key: "POSTPONE_FALLBACK_MIN", label: "Dời khi không có ai phía sau", unit: "phút", min: 1, max: 120, help: "Nếu không có ai đứng sau thì dời thêm bấy nhiêu phút" },
  { key: "GRACE_MIN", label: "Ân hạn đến trễ", unit: "phút", min: 0, max: 120, help: "Đến trễ quá số phút này sau giờ hẹn thì mất ưu tiên giờ hẹn, tính như vãng lai" },
  { key: "ELDERLY_BONUS_MIN", label: "Ưu tiên người cao tuổi / trẻ nhỏ", unit: "phút", min: 0, max: 120, help: "Được xếp sớm hơn bấy nhiêu phút (ưu tiên có giới hạn)" },
  { key: "SELF_CHECKIN_EARLY_MIN", label: "Mở cửa tự check-in trước giờ hẹn", unit: "phút", min: 0, max: 240, help: "Bệnh nhân tự check-in được từ bấy nhiêu phút trước giờ hẹn" },
  { key: "DEFAULT_DURATION_MIN", label: "Thời lượng khám mặc định", unit: "phút", min: 1, max: 120, help: "Dùng khi chưa có dữ liệu lịch sử để dự đoán" },
  { key: "HEATMAP_YELLOW_MIN", label: "Ngưỡng vàng của bản đồ nhiệt", unit: "phút chờ", min: 1, max: 240, help: "Chờ từ mức này trở lên: phòng chuyển vàng" },
  { key: "HEATMAP_RED_MIN", label: "Ngưỡng đỏ của bản đồ nhiệt", unit: "phút chờ", min: 2, max: 480, help: "Chờ từ mức này trở lên: phòng chuyển đỏ (phải lớn hơn ngưỡng vàng)" },
];
const BY_KEY = new Map(DEFINITIONS.map((d) => [d.key, d]));

const bad = (msg) => new QueueError("BAD_REQUEST", msg, 400);

/** Kiểm tra một giá trị cho một khoá. */
const validateValue = (def, v) => {
  const n = Number(v);
  if (v === "" || v === null || v === undefined || !Number.isInteger(n)) throw bad(`${def.label}: phải là số nguyên`);
  if (n < def.min || n > def.max) throw bad(`${def.label}: phải từ ${def.min} đến ${def.max} ${def.unit}`);
  return n;
};

const readRows = async () => (await db.sequelize.query("SELECT `key`, value, updated_by AS updatedBy, updated_at AS updatedAt FROM app_settings"))[0];
const parseValue = (v) => { if (typeof v === "string") { try { return JSON.parse(v); } catch (e) { return NaN; } } return v; };

/** Nạp các giá trị ghi đè từ CSDL vào CONFIG (giá trị hỏng/ngoài khoảng bị bỏ qua, về mặc định). Trả số khoá đã áp dụng. */
const load = async () => {
  const overrides = {};
  for (const r of await readRows()) {
    const def = BY_KEY.get(r.key);
    if (!def) continue;
    try { overrides[r.key] = validateValue(def, parseValue(r.value)); } catch (e) { /* bỏ qua giá trị hỏng */ }
  }
  // quay về mặc định cho khoá không còn ghi đè, rồi áp ghi đè
  applyConfig({ ...CONFIG_DEFAULTS, ...overrides });
  return Object.keys(overrides).length;
};

/** Danh sách tham số kèm giá trị đang dùng, mặc định, và có đang bị ghi đè không. */
const getAll = async () => {
  const rows = new Map((await readRows()).map((r) => [r.key, r]));
  return DEFINITIONS.map((d) => {
    const row = rows.get(d.key);
    return { ...d, default: CONFIG_DEFAULTS[d.key], value: CONFIG[d.key], overridden: !!row, updatedAt: row ? row.updatedAt : null, updatedBy: row ? row.updatedBy : null };
  });
};

/**
 * Cập nhật nhiều khoá một lúc: { KEY: số } để ghi đè, { KEY: null } để về mặc định. Tất cả hoặc không gì cả.
 * @returns {{ changed: string[], settings: Array }}
 */
const update = async ({ changes, actor }) => {
  if (!changes || typeof changes !== "object" || Array.isArray(changes) || !Object.keys(changes).length) throw bad("Không có thay đổi nào");
  const next = {};
  for (const [key, raw] of Object.entries(changes)) {
    const def = BY_KEY.get(key);
    if (!def) throw bad(`Tham số không tồn tại: ${key}`);
    next[key] = raw === null ? null : validateValue(def, raw);
  }
  // ràng buộc chéo trên giá trị SAU khi áp dụng
  const after = (k) => (k in next ? (next[k] === null ? CONFIG_DEFAULTS[k] : next[k]) : CONFIG[k]);
  if (after("HEATMAP_RED_MIN") <= after("HEATMAP_YELLOW_MIN")) throw bad("Ngưỡng đỏ phải lớn hơn ngưỡng vàng");

  await db.sequelize.transaction(async (t) => {
    for (const [key, value] of Object.entries(next)) {
      if (value === null) await db.sequelize.query("DELETE FROM app_settings WHERE `key` = ?", { replacements: [key], transaction: t });
      else {
        await db.sequelize.query(
          "INSERT INTO app_settings (`key`, value, updated_by) VALUES (?, CAST(? AS JSON), ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by)",
          { replacements: [key, JSON.stringify(value), actor && actor.id ? actor.id : null], transaction: t }
        );
      }
    }
  });
  await load();
  return { changed: Object.keys(next), settings: await getAll() };
};

let timer = null;
/** Nạp lúc khởi động và làm mới định kỳ (nhiều tiến trình cùng đọc một CSDL). */
const start = async () => {
  try { await load(); } catch (e) { logger.error("[Settings] không nạp được cấu hình:", e.message); }
  if (!timer) {
    timer = setInterval(() => load().catch((e) => logger.error("[Settings] làm mới lỗi:", e.message)), REFRESH_MS);
    timer.unref();
  }
};

module.exports = { DEFINITIONS, validateValue, load, getAll, update, start, REFRESH_MS };
