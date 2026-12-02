/**
 * Hình dạng JSON dùng chung cho nội dung bác sĩ, lịch trực và lịch hẹn (Markdown, Doctor_Infor, schedule, appointment).
 * Hợp đồng API của giao diện hiện có; dữ liệu nguồn là mô hình v3 (xem docs/CSDL_V3.md).
 */
const { dateToMs } = require("./dateKey");

/** Bản dịch (specialty/clinic/handbook/doctor) -> object "Markdown" kiểu cũ. */
const markdownOf = (t) =>
  t
    ? {
        contentHTML: t.contentHtml ?? null,
        contentMarkdown: t.contentMarkdown ?? null,
        description: t.description ?? null,
      }
    : null;

/**
 * DoctorProfile (+ 1 bản dịch theo ngôn ngữ) -> object "Doctor_Infor" kiểu cũ.
 * Có thể truyền kèm priceTypeData/paymentTypeData/provinceTypeData (đã include AllCode).
 */
const doctorInforOf = (profile, tr, lang) => {
  if (!profile) return null;
  const p = typeof profile.get === "function" ? profile.get({ plain: true }) : profile;
  const t = tr && typeof tr.get === "function" ? tr.get({ plain: true }) : tr || {};
  return {
    id: p.doctorId,
    doctorId: p.doctorId,
    specialtyId: p.specialtyId,
    priceId: p.priceId,
    provinceId: p.provinceId,
    paymentId: p.paymentId,
    addressClinic: t.clinicAddress ?? null,
    nameClinic: t.clinicName ?? null,
    note: t.note ?? null,
    count: p.bookingCount ?? null,
    lang: lang || t.lang || null,
    priceTypeData: p.priceTypeData,
    paymentTypeData: p.paymentTypeData,
    provinceTypeData: p.provinceTypeData,
  };
};

/** Schedule -> object kiểu cũ (date = chuỗi ms 00:00 giờ VN). */
const scheduleOf = (s) => {
  if (!s) return null;
  const p = typeof s.get === "function" ? s.get({ plain: true }) : { ...s };
  return { ...p, date: dateToMs(p.workDate) };
};

/** Booking -> object kiểu cũ (date = chuỗi ms; id giữ số, thêm code). */
const bookingOf = (b) => {
  if (!b) return null;
  const p = typeof b.get === "function" ? b.get({ plain: true }) : { ...b };
  // Hình dạng cũ: patientId = tài khoản đặt lịch, patientProfileId = người được khám (mô hình mới: bookedByUserId / patientId)
  return { ...p, patientId: p.bookedByUserId, patientProfileId: p.patientId, date: dateToMs(p.workDate) };
};

module.exports = { markdownOf, doctorInforOf, scheduleOf, bookingOf };
