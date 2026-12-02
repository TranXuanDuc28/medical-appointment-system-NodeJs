/**
 * Một bệnh viện (v3 pha 6b): hospital_profile đúng một dòng, dịch vụ đọc/ghi, ràng buộc CSDL. Cần MySQL thật (RUN_DB_TESTS=1).
 * Test tự khôi phục nội dung bệnh viện về như trước khi chạy.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");

const enabled = process.env.RUN_DB_TESTS === "1";
const opt = { skip: !enabled };

after(async () => {
  if (enabled) await require("../src/models/index").sequelize.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const svc = () => require("../src/services/hospitalService");
const models = () => require("../src/models/index");

/** Chụp/khôi phục toàn bộ nội dung bệnh viện (kể cả khi chưa có dòng nào). */
const snapshot = async () => {
  const db = models();
  const [[prof]] = await db.sequelize.query("SELECT image, phone_number, is_active FROM hospital_profile WHERE id = 1");
  const [tr] = await db.sequelize.query("SELECT lang, name, address, description, content_markdown, content_html FROM hospital_profile_translations WHERE hospital_id = 1");
  return { prof: prof || null, tr };
};
const restore = async (snap) => {
  const db = models();
  await db.sequelize.query("DELETE FROM hospital_profile_translations");
  await db.sequelize.query("DELETE FROM hospital_profile");
  if (!snap.prof) return;
  await db.sequelize.query("INSERT INTO hospital_profile (id, image, phone_number, is_active) VALUES (1, ?, ?, ?)", { replacements: [snap.prof.image, snap.prof.phone_number, snap.prof.is_active] });
  for (const t of snap.tr) {
    await db.sequelize.query("INSERT INTO hospital_profile_translations (hospital_id, lang, name, address, description, content_markdown, content_html) VALUES (1, ?, ?, ?, ?, ?, ?)",
      { replacements: [t.lang, t.name, t.address, t.description, t.content_markdown, t.content_html] });
  }
};

test("lưu rồi đọc lại: tạo khi chưa có, cập nhật từng ngôn ngữ, thiếu bản dịch thì dùng tiếng Việt, ảnh không bị xoá khi không gửi ảnh", opt, async () => {
  const snap = await snapshot();
  try {
    await restore({ prof: null, tr: [] });
    assert.equal((await svc().getHospital("vi")).errCode, 2, "chưa có dòng nào: báo chưa có thông tin");

    const img = Buffer.from("anh-gia").toString("base64");
    let r = await svc().saveHospital({ lang: "vi", name: "BV Thử", address: "Đà Nẵng", contentHTML: "<p>x</p>", contentMarkdown: "x", imageBase64: img, phoneNumber: "0123" });
    assert.equal(r.errCode, 0);
    let g = await svc().getHospital("vi");
    assert.equal(g.errCode, 0);
    assert.equal(g.data.name, "BV Thử");
    assert.equal(g.data.contentHTML, "<p>x</p>");
    assert.equal(g.data.phoneNumber, "0123");
    assert.ok(g.data.image, "có ảnh");
    assert.ok(Array.isArray(g.data.doctors));

    // chưa có tiếng Anh: đọc "en" trả bản tiếng Việt thay vì trống
    assert.equal((await svc().getHospital("en")).data.name, "BV Thử");
    r = await svc().saveHospital({ lang: "en", name: "Test Hospital" });
    assert.equal(r.errCode, 0);
    assert.equal((await svc().getHospital("en")).data.name, "Test Hospital");
    assert.equal((await svc().getHospital("vi")).data.name, "BV Thử", "ngôn ngữ khác không bị đụng");

    // cập nhật không gửi ảnh/số điện thoại: giữ nguyên
    await svc().saveHospital({ lang: "vi", name: "BV Thử 2" });
    g = await svc().getHospital("vi");
    assert.equal(g.data.name, "BV Thử 2");
    assert.equal(g.data.phoneNumber, "0123");
    assert.ok(g.data.image, "ảnh còn nguyên");
    assert.equal(g.data.address, "Đà Nẵng", "trường không gửi thì giữ giá trị cũ");

    const [[n]] = await models().sequelize.query("SELECT COUNT(*) n FROM hospital_profile");
    assert.equal(Number(n.n), 1, "luôn đúng một dòng");
  } finally {
    await restore(snap);
  }
});

test("lưu sai: ngôn ngữ lạ, thiếu tên, quá dài → từ chối, không ghi gì", opt, async () => {
  const snap = await snapshot();
  try {
    assert.equal((await svc().saveHospital({ lang: "fr", name: "x" })).errCode, 1);
    assert.equal((await svc().saveHospital({ name: "x" })).errCode, 1);
    assert.equal((await svc().saveHospital({ lang: "vi", name: "   " })).errCode, 1);
    assert.equal((await svc().saveHospital({ lang: "vi", name: "a".repeat(256) })).errCode, 1);
    assert.equal((await svc().saveHospital({ lang: "vi", name: "ok", phoneNumber: "9".repeat(33) })).errCode, 1);
    assert.deepEqual(await snapshot(), snap, "không đổi gì");
  } finally {
    await restore(snap);
  }
});

test("ràng buộc CSDL: chỉ một bệnh viện (id = 1), mã phòng duy nhất toàn hệ thống, không còn clinic_id", opt, async () => {
  const db = models();
  await assert.rejects(db.sequelize.query("INSERT INTO hospital_profile (id) VALUES (2)"), /chk_hospital_profile_single|Check constraint/i);
  await assert.rejects(db.sequelize.query("INSERT INTO hospital_profile_translations (hospital_id, lang, name) VALUES (1, 'fr', 'x')"), /chk_hospital_translations_lang|Check constraint|foreign key/i);

  const [[room]] = await db.sequelize.query("SELECT code FROM rooms LIMIT 1");
  if (room) await assert.rejects(db.Room.create({ code: room.code, name: "trùng mã", isActive: true }), (e) => e.original && e.original.code === "ER_DUP_ENTRY");

  for (const t of ["rooms", "doctor_profiles"]) {
    const [cols] = await db.sequelize.query(`SHOW COLUMNS FROM ${t} LIKE 'clinic_id'`);
    assert.equal(cols.length, 0, `${t} không còn clinic_id`);
  }
  for (const t of ["clinics", "clinic_translations"]) {
    const [r] = await db.sequelize.query(`SHOW TABLES LIKE '${t}'`);
    assert.equal(r.length, 0, `${t} đã được thay`);
  }
});
