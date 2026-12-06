/**
 * Test quên mật khẩu.
 *  - Phần thuần (kiểm tra đầu vào, nội dung email): luôn chạy.
 *  - Phần DB (RUN_DB_TESTS=1): luồng thật yêu cầu -> đổi mật khẩu -> dùng lại token; dữ liệu được dọn sau khi chạy.
 */
const test = require("node:test");
const { after } = test;
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const svc = require("../src/services/passwordResetService");
const { buildPasswordResetEmail } = require("../src/utils/passwordResetEmail");

const enabled = process.env.RUN_DB_TESTS === "1";
const dbOpt = { skip: !enabled };
after(async () => { if (enabled) await require("../src/models/index").sequelize.close(); });

test("isValidEmail / validatePassword", () => {
  assert.ok(svc.isValidEmail("a@b.co"));
  for (const e of ["", "abc", "a@b", "a b@c.d", null, undefined, 5]) assert.equal(svc.isValidEmail(e), false);
  assert.throws(() => svc.validatePassword("12345"), (e) => e.status === 400);
  assert.throws(() => svc.validatePassword("x".repeat(73)), (e) => e.status === 400);
  assert.throws(() => svc.validatePassword(undefined), (e) => e.status === 400);
  svc.validatePassword("123456");
});

test("request từ chối email sai định dạng trước khi chạm DB", async () => {
  await assert.rejects(() => svc.request("khong-hop-le"), (e) => e.status === 400);
});

test("reset từ chối token sai định dạng / mật khẩu yếu trước khi chạm DB", async () => {
  await assert.rejects(() => svc.reset("abc", "123"), (e) => e.status === 400);
  assert.deepEqual(await svc.checkToken("abc"), { valid: false });
});

test("email: escape tên + hai ngôn ngữ", () => {
  const vi = buildPasswordResetEmail({ name: "<script>x</script>", link: "http://l/?t=1&a=2" });
  assert.match(vi.subject, /Đặt lại mật khẩu/);
  assert.ok(!vi.html.includes("<script>"));
  assert.ok(vi.html.includes("t=1&amp;a=2"));
  assert.match(buildPasswordResetEmail({ name: "A", link: "x", language: "en" }).subject, /Reset/);
});

test("luồng thật: yêu cầu -> đổi mật khẩu -> token dùng một lần, phiên cũ bị thu hồi", dbOpt, async () => {
  const db = require("../src/models/index");
  const email = `pr-test-${Date.now()}@example.com`;
  const user = await db.User.create({ email, password: bcrypt.hashSync("oldpass1", 10), firstName: "T", lastName: "Test", roleId: "R3", tokenVersion: 0 });
  // chặn gửi mail thật
  const orig = svc.deps.sendMail;
  svc.deps.sendMail = async () => {};
  try {
    assert.deepEqual(await svc.request("nobody-" + Date.now() + "@example.com"), { sent: false });
    const r = await svc.request(email);
    assert.equal(r.sent, true);
    assert.deepEqual(await svc.request(email), { sent: false }); // cooldown
    assert.deepEqual(await svc.checkToken(r.token), { valid: true });
    await db.sequelize.models.RefreshToken.create({ userId: user.id, tokenHash: "f".repeat(64), expiresAt: new Date(Date.now() + 1e6) });

    await svc.reset(r.token, "newpass1");
    const fresh = await db.User.findByPk(user.id);
    assert.ok(bcrypt.compareSync("newpass1", fresh.password));
    assert.equal(fresh.tokenVersion, 1);
    const rt = await db.sequelize.models.RefreshToken.findOne({ where: { userId: user.id } });
    assert.ok(rt.revokedAt);
    await assert.rejects(() => svc.reset(r.token, "another1"), (e) => e.status === 400); // dùng lại
    assert.deepEqual(await svc.checkToken(r.token), { valid: false });
  } finally {
    svc.deps.sendMail = orig;
    await db.sequelize.models.RefreshToken.destroy({ where: { userId: user.id } });
    await db.User.destroy({ where: { id: user.id }, force: true });
  }
});
