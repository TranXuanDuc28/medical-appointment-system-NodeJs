"use strict";
const { legacyCodeOf, legacyUpdate, LEGACY_LABELS } = require("../utils/appointmentStatus");

module.exports = (sequelize, DataTypes) => {
  const Booking = sequelize.define(
    "Booking",
    {
      code: DataTypes.STRING(16),
      doctorId: DataTypes.BIGINT.UNSIGNED,
      workDate: { type: DataTypes.DATEONLY, field: "work_date" },
      timeType: { type: DataTypes.STRING(32), field: "time_code" },
      patientId: DataTypes.BIGINT.UNSIGNED,
      patientProfileId: DataTypes.BIGINT.UNSIGNED,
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
    { tableName: "bookings" }
  );
  Booking.associate = (models) => {
    const ref = { targetKey: "keyMap", constraints: false };
    Booking.belongsTo(models.User, { foreignKey: "patientId", targetKey: "id", as: "patientData" });
    Booking.belongsTo(models.User, { foreignKey: "doctorId", targetKey: "id", as: "doctorData" });
    Booking.belongsTo(models.Patient, { foreignKey: "patientProfileId", as: "patientProfile" }); // cột đổi tên thành patient_id ở pha 3
    Booking.belongsTo(models.AllCode, { foreignKey: "timeType", as: "timeTypeDataPatient", ...ref });
    Booking.belongsTo(models.DoctorProfile, { foreignKey: "doctorId", targetKey: "doctorId", as: "doctorInforData", constraints: false });
    Booking.hasOne(models.Payment, { foreignKey: "bookingId", as: "bookingData" });
    Booking.hasOne(models.MedicalRecord, { foreignKey: "bookingId", as: "medicalRecord" });
  };
  return Booking;
};
