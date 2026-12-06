/**
 * Email báo đã dời lịch hẹn: phần thuần (dựng nội dung + điều kiện được phép gửi), tách khỏi emailServices (ESM + nodemailer) để test được.
 */
const escapeHtml = (v) => String(v === undefined || v === null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Nội dung email báo đã dời lịch (hàm thuần; mọi giá trị đều được escape vì tên người dùng nhập tự do). */
const buildRescheduleEmail = ({ patientName, doctorName, code, oldTime, newTime, language }) => {
  const e = { patientName: escapeHtml(patientName), doctorName: escapeHtml(doctorName), code: escapeHtml(code), oldTime: escapeHtml(oldTime), newTime: escapeHtml(newTime) };
  if (language === "en") {
    return {
      subject: "Your appointment has been rescheduled",
      html: `<h3>Hello ${e.patientName}!</h3>
    <p>Your appointment at Life Care has been rescheduled.</p>
    <div>Booking code: <b>${e.code}</b></div>
    <div>Doctor: <b>${e.doctorName}</b></div>
    <div>Previous time: <s>${e.oldTime}</s></div>
    <div>New time: <b>${e.newTime}</b></div>
    <p>If you did not request this change, please contact the clinic.</p>`,
    };
  }
  return {
    subject: "Lịch khám của bạn đã được dời",
    html: `<h3>Xin chào ${e.patientName}!</h3>
    <p>Lịch khám của bạn tại Life Care đã được dời sang thời gian mới.</p>
    <div>Mã lịch hẹn: <b>${e.code}</b></div>
    <div>Bác sĩ: <b>${e.doctorName}</b></div>
    <div>Thời gian cũ: <s>${e.oldTime}</s></div>
    <div>Thời gian mới: <b>${e.newTime}</b></div>
    <p>Nếu bạn không yêu cầu thay đổi này, vui lòng liên hệ phòng khám.</p>`,
  };
};

/** Chỉ gửi khi đã cấu hình tài khoản gửi thư; không gửi khi chạy test (node --test) hoặc EMAIL_DISABLED=true để khỏi gửi nhầm ra ngoài. */
const emailEnabled = (env = process.env) =>
  !!(env.EMAIL_APP && env.EMAIL_APP_PASSWORD) && !env.NODE_TEST_CONTEXT && String(env.EMAIL_DISABLED).toLowerCase() !== "true";

module.exports = { buildRescheduleEmail, emailEnabled, escapeHtml };
