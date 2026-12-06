const logger = require("../utils/logger");
import db from "../models/index";
require("dotenv").config();
import emailService from "./emailServices";
import bookingService from "./bookingService";
import triageService from "./ai/triageService";
import { dateToMs } from "../utils/dateKey";
import { LABELS_VI } from "../utils/appointmentStatus";

let buildUrlEmail = (doctorId, token) => {
  let result = `${process.env.URL_REACT}/verify-booking?token=${token}&doctorId=${doctorId}`;
  return result;
};
/**
 * Đặt lịch: giữ chỗ trong transaction (bookingService) -> commit -> mới gửi email xác nhận.
 * Nếu gửi email lỗi thì huỷ giữ chỗ để không kẹt slot.
 */
let postBookAppointmentServices = async (data) => {
  const result = await bookingService.createBooking(data);
  if (result.errCode !== 0) return result;

  const { booking } = result;
  try {
    await emailService.sendSimpleEmail({
      reciverEmail: data.email,
      patientName: data.fullName,
      time: data.timeString,
      doctorName: data.doctorName,
      language: data.language,
      redirectLink: buildUrlEmail(booking.doctorId, booking.token),
    });
  } catch (emailError) {
    logger.error("[Booking] Gửi email xác nhận lỗi, nhả slot:", emailError.message);
    await bookingService.cancelBookingById(booking.id, { force: true });
    return {
      errCode: 8,
      errMessage: "Không gửi được email xác nhận, vui lòng thử lại sau!",
    };
  }

  // Lưu triệu chứng + mức nặng bệnh nhân khai (kèm gợi ý của AI nếu có) – best-effort, không chặn việc đặt lịch
  if (data.symptoms || data.severity) {
    triageService
      .recordIntake({ bookingId: booking.id, userId: booking.patientId, text: data.symptoms, severity: data.severity })
      .catch((e) => logger.error("[AI] không lưu được triệu chứng:", e.message));
  }

  // KHÔNG trả token (token là bí mật xác thực email)
  return {
    errCode: 0,
    errMessage: "Save infor patient succeed!",
    bookingId: booking.id,
    patientId: booking.patientId,
    doctorId: booking.doctorId,
    slotKey: result.slotKey,
    slotStatus: result.slotStatus,
    holdMinutes: result.holdMinutes,
  };
};

let rescheduleAppointment = async (bookingId, { date, timeType } = {}, actor) => {
  if (!bookingId) return { errCode: 1, errMessage: "Missing parameter: bookingId" };
  return bookingService.rescheduleBookingById(bookingId, { actor, date, timeType });
};

let postVerifyBookAppointment = (data) => bookingService.verifyBooking(data || {});

let cancelAppointment = async (bookingId, actor) => {
  if (!bookingId) return { errCode: 1, errMessage: "Missing parameter: bookingId" };
  return bookingService.cancelBookingById(bookingId, { actor });
};
/**
 * Lịch hẹn của một bệnh nhân. Shape giữ như API cũ:
 * { id, doctorName, specialty, time (chuỗi ms của ngày khám), timeType (nhãn), status (nhãn) }
 */
let getPatientAppointments = async (patientId) => {
  try {
    if (!patientId) {
      return { errCode: 1, errMessage: "Missing required parameter: patientId" };
    }
    const appointments = await db.Appointment.findAll({
      where: { bookedByUserId: patientId },
      include: [
        { model: db.AllCode, as: "timeTypeDataPatient", attributes: ["valueEn", "valueVi"] },
        {
          model: db.User,
          as: "doctorData",
          attributes: ["firstName", "lastName"],
          include: [
            {
              model: db.DoctorProfile,
              as: "doctorProfile",
              attributes: ["specialtyId"],
              include: [
                {
                  model: db.Specialty,
                  as: "doctorSpecialty",
                  attributes: ["id"],
                  include: [{ model: db.Specialty_Translation, as: "specialtyData", attributes: ["name", "lang"] }],
                },
              ],
            },
          ],
        },
      ],
      order: [["createdAt", "DESC"]],
      raw: false,
    });

    const label = (c) => (c ? c.valueVi || c.valueEn : "");
    // Cho giao diện biết lịch nào còn huỷ/dời được (đã check-in? còn đủ giờ? đã dời mấy lần?) — cùng chính sách mà server kiểm tra khi thao tác
    const ids = appointments.map((b) => b.id);
    const visits = ids.length ? await db.Visit.findAll({ where: { bookingId: ids }, attributes: ["bookingId", "status"], raw: true }) : [];
    const starts = new Map((await db.TimeSlot.findAll({ attributes: ["code", "startTime"], raw: true })).map((s) => [s.code, String(s.startTime).slice(0, 5)]));
    const policyOf = (b) => {
      const mine = visits.filter((v) => String(v.bookingId) === String(b.id));
      const st = starts.get(b.timeType);
      const startMs = st ? new Date(`${String(b.workDate).slice(0, 10)}T${st}:00+07:00`).getTime() : null;
      return bookingService.changePolicy(b, {
        hasActiveVisit: mine.some((v) => ["WAITING", "CALLED", "IN_PROGRESS"].includes(v.status)),
        hasVisit: mine.some((v) => v.status !== "CANCELLED"),
        startMs: Number.isFinite(startMs) ? startMs : null,
      });
    };
    return {
      errCode: 0,
      data: appointments.map((b) => {
        const policy = policyOf(b);
        const doctor = b.doctorData;
        const translations = (doctor && doctor.doctorProfile && doctor.doctorProfile.doctorSpecialty
          && doctor.doctorProfile.doctorSpecialty.specialtyData) || [];
        const tr = translations.find((t) => t.lang === "vi") || translations[0];
        return {
          id: b.id,
          code: b.code,
          doctorName: doctor ? `${doctor.firstName} ${doctor.lastName}` : "",
          specialty: tr ? tr.name : "N/A",
          time: dateToMs(b.workDate),
          timeType: label(b.timeTypeDataPatient),
          status: LABELS_VI[b.status] || b.status,
          statusCode: b.status,
          doctorId: b.doctorId,
          timeCode: b.timeType,
          rescheduleCount: Number(b.rescheduleCount || 0),
          maxReschedules: bookingService.MAX_RESCHEDULES,
          canCancel: policy.canCancel,
          cancelBlockedReason: policy.reason,
          canReschedule: policy.canReschedule,
          rescheduleBlockedReason: policy.rescheduleReason,
        };
      }),
    };
  } catch (error) {
    logger.error("Error fetching patient appointments:", error);
    return { errCode: -1, errMessage: "Error from the server" };
  }
};

/** Lịch sử khám (hồ sơ bệnh án) của bệnh nhân. Shape cũ: dòng History + `User` = bác sĩ khám. */
let getPatientHistory = async (patientId) => {
  if (!patientId) {
    return { errCode: 1, errMessage: "Missing required parameter: patientId" };
  }
  return { errCode: 0, data: await require("./encounterService").historyOfAccount(patientId) };
};
module.exports = {
  postBookAppointmentServices: postBookAppointmentServices,
  postVerifyBookAppointment: postVerifyBookAppointment,
  cancelAppointment: cancelAppointment,
  rescheduleAppointment: rescheduleAppointment,
  getPatientAppointments: getPatientAppointments,
  getPatientHistory: getPatientHistory,
};
