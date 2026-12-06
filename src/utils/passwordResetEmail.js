/** Email đặt lại mật khẩu: hàm thuần (tách khỏi nodemailer để test được). Mọi giá trị đều được escape. */
const escapeHtml = (v) => String(v === undefined || v === null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const buildPasswordResetEmail = ({ name, link, minutes = 30, language }) => {
  const n = escapeHtml(name);
  const href = escapeHtml(link);
  const btn = `display:inline-block;padding:12px 24px;border-radius:10px;background:#0d9488;color:#fff;text-decoration:none;font-weight:700`;
  if (language === "en") {
    return {
      subject: "Reset your Life Care password",
      html: `<h3>Hello ${n}!</h3>
    <p>We received a request to reset the password of your Life Care account.</p>
    <p><a href="${href}" style="${btn}">Reset password</a></p>
    <p>This link is valid for ${minutes} minutes and can be used once. If you did not request this, you can safely ignore this email — your password will not change.</p>`,
    };
  }
  return {
    subject: "Đặt lại mật khẩu Life Care",
    html: `<h3>Xin chào ${n}!</h3>
    <p>Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản Life Care của bạn.</p>
    <p><a href="${href}" style="${btn}">Đặt lại mật khẩu</a></p>
    <p>Liên kết có hiệu lực trong ${minutes} phút và chỉ dùng được một lần. Nếu bạn không yêu cầu, hãy bỏ qua email này — mật khẩu sẽ không thay đổi.</p>`,
  };
};

module.exports = { buildPasswordResetEmail, escapeHtml };
