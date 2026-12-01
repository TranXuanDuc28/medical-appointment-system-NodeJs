"use strict";
const { legacyCodeOf, legacyUpdate, LEGACY_LABELS } = require("../utils/appointmentStatus");

module.exports = (sequelize, DataTypes) => {
  const Appointment = sequelize.define(
    "Appointment",
    {
      code: DataTypes.STRING(16),
      doctorId: DataTypes.BIGINT.UNSIGNED,
      workDate: { type: DataTypes.DATEONLY, field: "work_date" },
      timeType: { type: DataTypes.STRING(32), field: "time_code" },
      bookedByUserId: { type: DataTypes.BIGINT.UNSIGNED, field: "booked_by_user_id" }, // tài khoản đặt lịch
      patientId: { type: DataTypes.BIGINT.UNSIGNED, field: "patient_id" }, // người được khám (bảng patients)
      status: DataTypes.ENUM("HELD", "CONFIRMED", "FULFILLED", "CANCELLED", "EXPIRED", "NO_SHOW"),
      billingStage: { type: DataTypes.ENUM("NONE", "EXAMINED", "UNPAID", "PAID"), field: "billing_stage" }, // cột tạm của luồng thu tiền cũ, bỏ ở pha 5
      // Tương thích với code/giao diện cũ (bỏ cùng lớp legacy* ở pha 5–6): mã S1–S6 suy ra từ (status, billingStage)
      statusId: {
        type: DataTypes.VIRTUAL,
        get() { return legacyCodeOf({ status: this.getDataValue("status"), billingStage: this.getDataValue("billingStage") }); },
        set(code) { const m = legacyUpdate(code); this.setDataValue("status", m.status); this.setDataValue("billingStage", m.billingStage); },
      },
      statusDataPatient: {
        type: DataTypes.VIRTUAL,
        get() { return LEGACY_LABELS[legacyCodeOf({ status: this.getDataValue("status"), billingStage: this.getDataValue("billingStage") })] || null; },
      },
      source: DataTypes.ENUM("ONLINE", "WALK_IN"),
      symptoms: DataTypes.TEXT,
      confirmTokenHash: DataTypes.STRING(64),
      holdExpiresAt: DataTypes.DATE,
      confirmedAt: DataTypes.DATE,
      cancelledAt: DataTypes.DATE,
      cancelReason: DataTypes.STRING,
    },
    { tableName: "appointments" }
  );
  Appointment.associate = (models) => {
    const ref = { targetKey: "keyMap", constraints: false };
    Appointment.belongsTo(models.User, { foreignKey: "bookedByUserId", targetKey: "id", as: "patientData" }); // alias giữ cho API cũ: tài khoản đặt lịch
    Appointment.belongsTo(models.User, { foreignKey: "doctorId", targetKey: "id", as: "doctorData" });
    Appointment.belongsTo(models.Patient, { foreignKey: "patientId", as: "patient" });
    Appointment.belongsTo(models.AllCode, { foreignKey: "timeType", as: "timeTypeDataPatient", ...ref });
    Appointment.belongsTo(models.DoctorProfile, { foreignKey: "doctorId", targetKey: "doctorId", as: "doctorInforData", constraints: false });
    Appointment.hasOne(models.Payment, { foreignKey: "bookingId", as: "bookingData" });
    Appointment.hasOne(models.MedicalRecord, { foreignKey: "bookingId", as: "medicalRecord" });
  };
  return Appointment;
};
