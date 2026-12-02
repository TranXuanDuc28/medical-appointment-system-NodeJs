/**
 * Cấu hình vận hành (v3 pha 6a): app_settings ghi đè CONFIG của hàng đợi. Cần MySQL thật (RUN_DB_TESTS=1).
 * Test tự khôi phục: xoá các dòng đã ghi và nạp lại CONFIG về mặc định.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");

const enabled = process.env.RUN_DB_TESTS === "1";
const opt = { skip: !enabled };

after(async () => {
  if (enabled) {
    const db = require("../src/models/index");
    await db.sequelize.query("DELETE FROM app_settings");
    await require("../src/services/settingsService").load();
    await db.sequelize.close();
  }
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const rejects = (p, re) => assert.rejects(p, (e) => { assert.equal(e.name, "QueueError"); assert.equal(e.code, "BAD_REQUEST"); assert.match(e.message, re); return true; });

test("danh sách tham số: mỗi khoá có nhãn, khoảng, mặc định và giá trị đang dùng", opt, async () => {
  const db = require("../src/models/index");
  await db.sequelize.query("DELETE FROM app_settings");
  const settings = require("../src/services/settingsService");
  await settings.load();
  const all = await settings.getAll();
  assert.equal(all.length, settings.DEFINITIONS.length);
  for (const s of all) {
    assert.ok(s.label && s.unit && Number.isInteger(s.min) && Number.isInteger(s.max), `thiếu mô tả ${s.key}`);
    assert.equal(s.value, s.default, `${s.key}: chưa ghi đè thì bằng mặc định`);
    assert.equal(s.overridden, false);
    assert.ok(s.default >= s.min && s.default <= s.max, `${s.key}: mặc định nằm trong khoảng cho phép`);
  }
});

test("cập nhật: có hiệu lực ngay ở CONFIG, lưu CSDL, về mặc định bằng null; nạp lại từ CSDL cho kết quả giống nhau", opt, async () => {
  const db = require("../src/models/index");
  const { CONFIG, CONFIG_DEFAULTS, applyConfig } = require("../src/services/queue/queueRules");
  const settings = require("../src/services/settingsService");
  await db.sequelize.query("DELETE FROM app_settings");
  await settings.load();

  const r = await settings.update({ changes: { MAX_CALLS: 5, GRACE_MIN: 20 }, actor: null });
  assert.deepEqual(r.changed.sort(), ["GRACE_MIN", "MAX_CALLS"]);
  assert.equal(CONFIG.MAX_CALLS, 5);
  assert.equal(CONFIG.GRACE_MIN, 20);
  const row = r.settings.find((s) => s.key === "MAX_CALLS");
  assert.equal(row.overridden, true);
  assert.equal(row.value, 5);
  assert.equal(row.default, CONFIG_DEFAULTS.MAX_CALLS);

  // tiến trình khác (hoặc khởi động lại): CONFIG về mặc định rồi nạp lại từ CSDL
  applyConfig(CONFIG_DEFAULTS);
  assert.equal(CONFIG.MAX_CALLS, CONFIG_DEFAULTS.MAX_CALLS);
  assert.equal(await settings.load(), 2, "hai khoá ghi đè");
  assert.equal(CONFIG.MAX_CALLS, 5);

  // về mặc định
  await settings.update({ changes: { MAX_CALLS: null }, actor: null });
  assert.equal(CONFIG.MAX_CALLS, CONFIG_DEFAULTS.MAX_CALLS);
  assert.equal((await settings.getAll()).find((s) => s.key === "MAX_CALLS").overridden, false);
  assert.equal(CONFIG.GRACE_MIN, 20, "khoá khác không bị đụng");

  // giá trị lưu thẳng vào CSDL bị hỏng/ngoài khoảng: bị bỏ qua khi nạp, không làm hỏng hệ thống
  await db.sequelize.query("INSERT INTO app_settings (`key`, value) VALUES ('MAX_CALLS', CAST('999' AS JSON)), ('KHONG_TON_TAI', CAST('1' AS JSON)) ON DUPLICATE KEY UPDATE value = VALUES(value)");
  await settings.load();
  assert.equal(CONFIG.MAX_CALLS, CONFIG_DEFAULTS.MAX_CALLS, "999 ngoài khoảng -> dùng mặc định");
  await db.sequelize.query("DELETE FROM app_settings");
  await settings.load();
});

test("cập nhật sai: không phải số nguyên, ngoài khoảng, khoá lạ, đỏ <= vàng -> từ chối và không ghi gì", opt, async () => {
  const db = require("../src/models/index");
  const { CONFIG } = require("../src/services/queue/queueRules");
  const settings = require("../src/services/settingsService");
  await db.sequelize.query("DELETE FROM app_settings");
  await settings.load();
  const before = { ...CONFIG };

  await rejects(settings.update({ changes: { MAX_CALLS: 1.5 }, actor: null }), /số nguyên/);
  await rejects(settings.update({ changes: { MAX_CALLS: "abc" }, actor: null }), /số nguyên/);
  await rejects(settings.update({ changes: { MAX_CALLS: 0 }, actor: null }), /từ 1 đến 10/);
  await rejects(settings.update({ changes: { MAX_CALLS: 11 }, actor: null }), /từ 1 đến 10/);
  await rejects(settings.update({ changes: { KHONG_TON_TAI: 1 }, actor: null }), /không tồn tại/);
  await rejects(settings.update({ changes: {}, actor: null }), /Không có thay đổi/);
  await rejects(settings.update({ changes: { HEATMAP_YELLOW_MIN: 30, HEATMAP_RED_MIN: 30 }, actor: null }), /đỏ phải lớn hơn/);
  // hợp lệ + không hợp lệ trong cùng một yêu cầu: tất cả hoặc không gì cả
  await rejects(settings.update({ changes: { GRACE_MIN: 25, MAX_CALLS: 99 }, actor: null }), /từ 1 đến 10/);

  assert.deepEqual({ ...CONFIG }, before, "CONFIG không đổi");
  const [[n]] = await db.sequelize.query("SELECT COUNT(*) n FROM app_settings");
  assert.equal(Number(n.n), 0, "không ghi dòng nào");

  // ràng buộc chéo tính trên giá trị sau khi áp dụng: nâng vàng vượt đỏ hiện tại là sai
  await rejects(settings.update({ changes: { HEATMAP_YELLOW_MIN: CONFIG.HEATMAP_RED_MIN }, actor: null }), /đỏ phải lớn hơn/);
});

test("cấu hình thật sự điều khiển hành vi: đổi MAX_POSTPONE/GRACE_MIN thì hàm sắp xếp đổi theo", opt, async () => {
  const db = require("../src/models/index");
  const rules = require("../src/services/queue/queueRules");
  const settings = require("../src/services/settingsService");
  await db.sequelize.query("DELETE FROM app_settings");
  await settings.load();
  const slotStart = new Date("2031-01-01T09:00:00+07:00");
  const late = new Date(slotStart.getTime() + 20 * 60 * 1000);
  const sortOf = () => rules.computeSortAt({ source: "APPOINTMENT", slotStart, checkInAt: late, priority: "NORMAL" }).getTime();
  assert.equal(sortOf(), late.getTime(), "đến trễ 20' > ân hạn 15' mặc định: tính theo giờ đến");
  await settings.update({ changes: { GRACE_MIN: 30 }, actor: null });
  assert.equal(sortOf(), slotStart.getTime(), "ân hạn 30': vẫn giữ ưu tiên giờ hẹn");
  await settings.update({ changes: { GRACE_MIN: null }, actor: null });
  assert.equal(sortOf(), late.getTime());
});
