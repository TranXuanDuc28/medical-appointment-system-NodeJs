/** Email báo dời lịch: phần thuần (nội dung, escape, điều kiện được phép gửi). Không gửi thư thật. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRescheduleEmail, emailEnabled, escapeHtml } = require("../src/utils/rescheduleEmail");

const base = { patientName: "Trần B", doctorName: "BS Nguyễn A", code: "AB12CD34", oldTime: "08:00 - 09:00 - 10/06/2031", newTime: "09:00 - 10:00 - 11/06/2031" };

test("nội dung tiếng Việt có đủ mã lịch, bác sĩ, giờ cũ (gạch) và giờ mới", () => {
  const { subject, html } = buildRescheduleEmail({ ...base, language: "vi" });
  assert.match(subject, /dời/);
  for (const t of ["Trần B", "BS Nguyễn A", "AB12CD34", "<s>08:00 - 09:00 - 10/06/2031</s>", "<b>09:00 - 10:00 - 11/06/2031</b>"]) assert.ok(html.includes(t), t);
});

test("language=en cho bản tiếng Anh; ngôn ngữ lạ mặc định tiếng Việt", () => {
  assert.match(buildRescheduleEmail({ ...base, language: "en" }).subject, /rescheduled/);
  assert.match(buildRescheduleEmail({ ...base, language: "xx" }).subject, /dời/);
});

test("tên người dùng nhập tự do được escape (chống chèn HTML)", () => {
  const { html } = buildRescheduleEmail({ ...base, patientName: '<img src=x onerror="alert(1)">', doctorName: "A & B" });
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  assert.ok(html.includes("A &amp; B"));
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(5), "5");
});

test("emailEnabled: cần tài khoản gửi thư; tắt khi test hoặc EMAIL_DISABLED=true", () => {
  const ok = { EMAIL_APP: "a@b.c", EMAIL_APP_PASSWORD: "x" };
  assert.equal(emailEnabled(ok), true);
  assert.equal(emailEnabled({}), false);
  assert.equal(emailEnabled({ EMAIL_APP: "a@b.c" }), false);
  assert.equal(emailEnabled({ ...ok, NODE_TEST_CONTEXT: "child-v8" }), false);
  assert.equal(emailEnabled({ ...ok, EMAIL_DISABLED: "TRUE" }), false);
  assert.equal(emailEnabled({ ...ok, EMAIL_DISABLED: "false" }), true);
});
