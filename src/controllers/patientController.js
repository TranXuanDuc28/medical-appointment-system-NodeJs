const logger = require("../utils/logger");
import patientServices from "../services/patientServices";
let postBookAppointment = async (req, res) => {
  try {
    let message = await patientServices.postBookAppointmentServices(req.body);
    return res.status(200).json(message);
  } catch (error) {
    return res.status(200).json({
      errCode: -1,
      errMessage: "Lỗi từ server!",
    });
  }
};

let postVerifyBookAppointment = async (req, res) => {
  try {
    let infor = await patientServices.postVerifyBookAppointment(req.body);
    return res.status(200).json(infor);
  } catch (e) {
    logger.info(e);
    return res.status(200).json({
      errCode: -1,
      errMessage: "Error from the server",
    });
  }
};
let getPatientAppointments = async (req, res) => {
  try {
    let patientId = req.query.patientId;
    if (!patientId) {
      return res.status(400).json({
        errCode: 1,
        errMessage: "Missing required parameter: patientId",
      });
    }
    let appointments = await patientServices.getPatientAppointments(patientId);
    return res.status(200).json(appointments);
  } catch (error) {
    logger.error("Error fetching patient appointments:", error);
    return res.status(500).json({
      errCode: -1,
      errMessage: "Error from the server",
    });
  }
};

let getPatientHistory = async (req, res) => {
  try {
    let patientId = req.query.patientId;
    if (!patientId) {
      return res.status(400).json({
        errCode: 1,
        errMessage: "Missing required parameter: patientId",
      });
    }
    let history = await patientServices.getPatientHistory(patientId);
    return res.status(200).json(history);
  } catch (error) {
    logger.error("Error fetching patient history:", error);
    return res.status(500).json({
      errCode: -1,
      errMessage: "Error from the server",
    });
  }
};
let postCancelAppointment = async (req, res) => {
  try {
    const message = await patientServices.cancelAppointment(
      req.body && req.body.bookingId,
      req.user
    );
    const status = message.errCode === 403 ? 403 : 200;
    return res.status(status).json(message);
  } catch (error) {
    logger.error("Error cancelling appointment:", error);
    return res.status(500).json({ errCode: -1, errMessage: "Lỗi từ server!" });
  }
};
/** POST /api/reschedule-appointment {bookingId, date, timeType} – dời lịch sang khung giờ khác của cùng bác sĩ */
let postRescheduleAppointment = async (req, res) => {
  try {
    const b = req.body || {};
    const message = await patientServices.rescheduleAppointment(b.bookingId, { date: b.date, timeType: b.timeType }, req.user);
    return res.status(message.errCode === 403 ? 403 : 200).json(message);
  } catch (error) {
    logger.error("Error rescheduling appointment:", error);
    return res.status(500).json({ errCode: -1, errMessage: "Lỗi từ server!" });
  }
};
module.exports = {
  postRescheduleAppointment: postRescheduleAppointment,
  postCancelAppointment: postCancelAppointment,
  postBookAppointment: postBookAppointment,
  postVerifyBookAppointment: postVerifyBookAppointment,
  getPatientAppointments: getPatientAppointments,
  getPatientHistory: getPatientHistory,
};
