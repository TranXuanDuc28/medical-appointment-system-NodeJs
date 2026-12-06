const logger = require("../utils/logger");
require("dotenv").config();
import nodemailer from "nodemailer";

// Gửi email xác nhận đặt lịch khám (Gốc - Chạy trực tiếp)
let sendSimpleEmailDirect = async (dataSend) => {
  let transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false, // Use `true` for port 465, `false` for all other ports
    auth: {
      user: process.env.EMAIL_APP,
      pass: process.env.EMAIL_APP_PASSWORD,
    },
    tls: {
      rejectUnauthorized: false, // Allow self-signed certificates
    },
  });

  try {
    let info = await transporter.sendMail({
      from: '"Ngô Thị Mỹ Lành" <ngomylanh1804@gmail.com>', // sender address
      to: dataSend.reciverEmail, // list of receivers
      subject: "Thông tin đặt lịch khám bệnh", // Subject line
      html: getBodyHTMLEmail(dataSend),
    });
    logger.info("✅ Gửi email xác nhận thành công:", info.messageId);
  } catch (error) {
    logger.error("❌ Gửi email xác nhận thất bại:", error);
    throw error;
  }
};

let getBodyHTMLEmail = (dataSend) => {
  let result = "";
  if (dataSend.language === "vi") {
    result = `
    <h3>Xin chào ${dataSend.patientName}!</h3>
    <p>Bạn nhận được email này vì đã đặt lịch khám online trên Life Care</p>
    <p>Thông tin đăt lịch khám bệnh</p>
    <div><b>Thời gian: ${dataSend.time}</b>
    </div>
     <div><b>Bác sĩ: ${dataSend.doctorName}</b>
    </div>
    <p>Nếu các thông tin trên là đúng sự thật vui lòng click vào đường link bên dưới để xác nhận và hoàn tất thủ tục đặt lịch khám bệnh</p>
    <div>
    <a href=${dataSend.redirectLink} target="_blank">Click here</a>
    </div>
    <div> Xin chân thành cảm ơn!</div>
    `;
  }
  if (dataSend.language === "en") {
    result = `
        <h3>Dear ${dataSend.patientName}!</h3>
    <p>You received this email because you booked an appointment online on Life Care.</p>
    <p>Information to schedule appointment</p>
    <div><b>Time: ${dataSend.time}</b>
    </div>
     <div><b>Doctor: ${dataSend.doctorName}</b>
    </div>
    <p>If the above information is correct, please click on the link below to confirm and complete the appointment procedure.</p>
    <div>
    <a href=${dataSend.redirectLink} target="_blank">Click here</a>
    </div>
    <div> Sincerely thank!</div>
    `;
  }
  return result;
};

let getBodyHTMLEmailRemedy = (dataSend) => {
  let result = "";
  let paymentSection = "";

  if (dataSend.payosUrl) {
    // Luồng PayOS: Hiển thị nút bấm thanh toán trực tuyến đẹp mắt
    paymentSection = `
      <div style="margin: 20px 0;">
        <p><b>Vui lòng nhấn vào nút bên dưới để tiến hành thanh toán trực tuyến (hỗ trợ chuyển khoản nhanh VietQR hoặc thẻ ngân hàng):</b></p>
        <a href="${dataSend.payosUrl}" target="_blank" 
           style="background: linear-gradient(135deg, #0070f3 0%, #00a4ff 100%); color: white; padding: 12px 24px; text-decoration: none; font-weight: bold; border-radius: 6px; display: inline-block; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1); font-family: sans-serif;">
          Thanh Toán Hóa Đơn (PayOS)
        </a>
      </div>
    `;
  } else {
    // Luồng Casso cũ: Đã tạm dừng hoạt động
    paymentSection = `
      <div style="margin-top: 20px; color: #721c24; background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 12px; border-radius: 6px; font-family: sans-serif;">
        <p><b>Thông báo:</b> Cổng thanh toán chuyển khoản thủ công (Casso) đang được bảo trì. Vui lòng liên hệ phòng khám để biết thêm chi tiết.</p>
      </div>
    `;
  }

  const examFeeText = dataSend.examinationPrice ? `${Number(dataSend.examinationPrice).toLocaleString("vi-VN")} đ` : "";
  const medFeeText = dataSend.medicinePrice ? `${Number(dataSend.medicinePrice).toLocaleString("vi-VN")} đ` : "0 đ";
  const totalFeeText = dataSend.amount ? `${Number(dataSend.amount).toLocaleString("vi-VN")} đ` : "";

  if (dataSend.language === "vi") {
    result = `
      <h3>Xin chào ${dataSend.patientInfo?.fullName || "Quý khách"}!</h3>
      <p>Bạn nhận được email này vì đã hoàn thành buổi khám bệnh trên hệ thống Life Care.</p>
      <p><b>Chi tiết kết quả & Chi phí khám chữa bệnh:</b></p>
      <div><b>Thời gian khám:</b> ${dataSend.time}</div>
      <div><b>Bác sĩ khám:</b> ${dataSend.doctorName}</div>
      <div style="margin: 12px 0; padding: 10px 15px; background-color: #f8f9fa; border: 1px solid #e9ecef; border-radius: 6px;">
        ${examFeeText ? `<div>• Phí khám chuyên khoa: <b>${examFeeText}</b></div>` : ''}
        <div>• Tiền thuốc điều trị: <b>${medFeeText}</b></div>
        <div style="font-size: 16px; color: #d32f2f; margin-top: 6px;">• <b>TỔNG VIỆN PHÍ CẦN THANH TOÁN: ${totalFeeText}</b></div>
      </div>
      <p><i>(Toa thuốc chi tiết được đính kèm trong tệp PDF đính kèm bên dưới)</i></p>
      ${paymentSection}
      <div style="margin-top: 15px;">Xin chân thành cảm ơn! Chúc bạn mau chóng bình phục sức khỏe!</div>
    `;
  } else {
    result = `
      <h3>Dear ${dataSend.patientInfo?.fullName || "Valued Patient"}!</h3>
      <p>You received this email because you completed a medical appointment on Life Care.</p>
      <p><b>Medical Examination & Bill Details:</b></p>
      <div><b>Time:</b> ${dataSend.time}</div>
      <div><b>Doctor:</b> ${dataSend.doctorName}</div>
      <div style="margin: 12px 0; padding: 10px 15px; background-color: #f8f9fa; border: 1px solid #e9ecef; border-radius: 6px;">
        ${examFeeText ? `<div>• Consultation Fee: <b>${examFeeText}</b></div>` : ''}
        <div>• Medication Fee: <b>${medFeeText}</b></div>
        <div style="font-size: 16px; color: #d32f2f; margin-top: 6px;">• <b>TOTAL HOSPITAL BILL: ${totalFeeText}</b></div>
      </div>
      <p><i>(Detailed medical prescription is attached as a PDF file)</i></p>
      ${dataSend.payosUrl ? `
        <div style="margin: 20px 0;">
          <p><b>Please click the button below to pay online (supports fast VietQR transfer or local bank card):</b></p>
          <a href="${dataSend.payosUrl}" target="_blank" 
             style="background: linear-gradient(135deg, #0070f3 0%, #00a4ff 100%); color: white; padding: 12px 24px; text-decoration: none; font-weight: bold; border-radius: 6px; display: inline-block; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1); font-family: sans-serif;">
            Pay Invoice (PayOS)
          </a>
        </div>
      ` : `
        <div style="margin-top: 20px; color: #721c24; background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 12px; border-radius: 6px; font-family: sans-serif;">
          <p><b>Notice:</b> The manual bank transfer (Casso) is currently undergoing maintenance. Please contact the clinic for more details.</p>
        </div>
      `}
      <div style="margin-top: 15px;">Thank you very much! Wishing you good health!</div>
    `;
  }

  return result;
};

// Gửi email kèm đơn thuốc (Gốc - Chạy trực tiếp)
let sendAttachmentDirect = async (dataSend) => {
  try {
    let transporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 587,
      secure: false, // Use `true` for port 465, `false` for all other ports
      auth: {
        user: process.env.EMAIL_APP,
        pass: process.env.EMAIL_APP_PASSWORD,
      },
      tls: {
        rejectUnauthorized: false, // Allow self-signed certificates
      },
    });
    let info = await transporter.sendMail({
      from: '"Ngô Thị Mỹ Lành" <ngomylanh1804@gmail.com>', // sender address
      to: dataSend.patientInfo.email, // list of receivers
      subject: "Kết quả đặt lịch khám bệnh và Hóa đơn", // Subject line
      html: getBodyHTMLEmailRemedy(dataSend),
      attachments: [
        {
          filename:
            dataSend.imgBase64 &&
            dataSend.imgBase64.startsWith("data:application/pdf")
              ? `don-thuoc.pdf`
              : `don-thuoc.png`,
          content: dataSend.imgBase64
            ? dataSend.imgBase64.split("base64,")[1]
            : "",
          encoding: "base64",
        },
      ],
    });
    logger.info("✅ Gửi email đơn thuốc kèm hóa đơn thành công:", info.messageId);
    return {
      errCode: 0,
      errMessage: "Send remedy success!",
    };
  } catch (error) {
    logger.error("❌ Gửi email đơn thuốc thất bại:", error);
    throw error;
  }
};

// Gửi email thông báo thanh toán thành công (Gốc - Chạy trực tiếp)
let sendEmailPaymentSuccessDirect = async (dataSend) => {
  let transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    auth: {
      user: process.env.EMAIL_APP,
      pass: process.env.EMAIL_APP_PASSWORD,
    },
    tls: {
      rejectUnauthorized: false,
    },
  });
  try {
    let info = await transporter.sendMail({
      from: '"Ngô Thị Mỹ Lành" <ngomylanh1804@gmail.com>',
      to: dataSend.reciverEmail,
      subject: "Thông báo: Giao dịch thanh toán thành công!",
      html: getBodyHTMLEmailPayment(dataSend),
    });
    logger.info("✅ Gửi email thanh toán thành công:", info.messageId);
  } catch (error) {
    logger.error("❌ Gửi email thanh toán thất bại:", error);
    throw error;
  }
};

let getBodyHTMLEmailPayment = (dataSend) => {
  let result = "";
  if (dataSend.language === "vi") {
    result = `
    <h3>Xin chào ${dataSend.patientName}!</h3>
    <p>Bạn đã thanh toán thành công chi phí khám bệnh tại Life Care</p>
    <p>Thông tin thanh toán</p>
    <div><b>Thời gian: ${dataSend.time}</b>
    </div>
     <div><b>Tổng chi phí đã thanh toán: ${dataSend.amount} VND</b>
    </div>
    <div> Xin chân thành cảm ơn!</div>
    `;
  }
  return result;
};

/* ---------------- EMAIL DỜI LỊCH (nội dung dựng ở utils/rescheduleEmail.js) ---------------- */
const { buildRescheduleEmail, emailEnabled } = require("../utils/rescheduleEmail");
const { buildPasswordResetEmail } = require("../utils/passwordResetEmail");

let sendRescheduleEmailDirect = async (dataSend) => {
  let transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    auth: { user: process.env.EMAIL_APP, pass: process.env.EMAIL_APP_PASSWORD },
    tls: { rejectUnauthorized: false },
  });
  const { subject, html } = buildRescheduleEmail(dataSend);
  try {
    let info = await transporter.sendMail({ from: '"Life Care" <' + process.env.EMAIL_APP + ">", to: dataSend.reciverEmail, subject, html });
    logger.info("✅ Gửi email dời lịch:", info.messageId);
  } catch (error) {
    logger.error("❌ Gửi email dời lịch thất bại:", error);
    throw error;
  }
};

let sendPasswordResetEmailDirect = async (dataSend) => {
  let transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    auth: { user: process.env.EMAIL_APP, pass: process.env.EMAIL_APP_PASSWORD },
    tls: { rejectUnauthorized: false },
  });
  const { subject, html } = buildPasswordResetEmail(dataSend);
  try {
    let info = await transporter.sendMail({ from: '"Life Care" <' + process.env.EMAIL_APP + ">", to: dataSend.reciverEmail, subject, html });
    logger.info("✅ Gửi email đặt lại mật khẩu:", info.messageId);
  } catch (error) {
    logger.error("❌ Gửi email đặt lại mật khẩu thất bại:", error);
    throw error;
  }
};

// ---------------- WRAPPERS GỬI QUA TASK QUEUE ----------------

let sendSimpleEmail = async (dataSend) => {
  const { addEmailJob } = require("../utils/queue");
  await addEmailJob("sendSimpleEmail", dataSend);
};

let sendPasswordResetEmail = async (dataSend) => {
  const { addEmailJob } = require("../utils/queue");
  await addEmailJob("sendPasswordResetEmail", dataSend);
};

let sendAttachment = async (dataSend) => {
  const { addEmailJob } = require("../utils/queue");
  await addEmailJob("sendAttachment", dataSend);
  return {
    errCode: 0,
    errMessage: "Remedy job has been added to queue!",
  };
};

let sendRescheduleEmail = async (dataSend) => {
  if (!emailEnabled()) return { sent: false, reason: "EMAIL_DISABLED" };
  const { addEmailJob } = require("../utils/queue");
  await addEmailJob("sendRescheduleEmail", dataSend);
  return { sent: true };
};

let sendEmailPaymentSuccess = async (dataSend) => {
  const { addEmailJob } = require("../utils/queue");
  await addEmailJob("sendEmailPaymentSuccess", dataSend);
};

module.exports = {
  sendSimpleEmail: sendSimpleEmail,
  sendAttachment: sendAttachment,
  sendEmailPaymentSuccess: sendEmailPaymentSuccess,
  sendRescheduleEmail: sendRescheduleEmail,
  sendPasswordResetEmail: sendPasswordResetEmail,
  sendPasswordResetEmailDirect: sendPasswordResetEmailDirect,
  
  // Export direct methods for BullMQ Worker
  sendSimpleEmailDirect: sendSimpleEmailDirect,
  sendAttachmentDirect: sendAttachmentDirect,
  sendEmailPaymentSuccessDirect: sendEmailPaymentSuccessDirect,
  sendRescheduleEmailDirect: sendRescheduleEmailDirect,
};
