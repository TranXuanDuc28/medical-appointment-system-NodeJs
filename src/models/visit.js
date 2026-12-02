"use strict";
/**
 * Lượt khám (v3 pha 4b; trước đây queue_tickets). Một lượt khám = một lần người bệnh đến khám: đặt lịch (appointment_id) hoặc vãng lai.
 * Tên thuộc tính JS giữ từ vựng "vé hàng đợi" (ticketDate, bookingId, patientProfileId) để API/socket/giao diện không đổi tên hàng loạt;
 * cột CSDL đã theo đúng mô hình đích (visit_date, appointment_id, patient_id).
 */
module.exports = (sequelize, DataTypes) => {
  const Visit = sequelize.define(
    "Visit",
    {
      bookingId: { type: DataTypes.BIGINT.UNSIGNED, field: "appointment_id" },
      roomId: DataTypes.BIGINT.UNSIGNED,
      doctorId: DataTypes.BIGINT.UNSIGNED,
      patientProfileId: { type: DataTypes.BIGINT.UNSIGNED, field: "patient_id" },
      ticketDate: { type: DataTypes.DATEONLY, field: "visit_date" },
      shift: DataTypes.ENUM("MORNING", "AFTERNOON"),
      seq: DataTypes.INTEGER,
      displayNo: DataTypes.STRING(16),
      source: DataTypes.ENUM("APPOINTMENT", "WALK_IN"),
      priority: DataTypes.ENUM("NORMAL", "PRIORITY", "EMERGENCY"),
      priorityReasonCode: { type: DataTypes.STRING(32), field: "priority_reason_code" },
      triagedBy: { type: DataTypes.BIGINT.UNSIGNED, field: "triaged_by" },
      triagedAt: { type: DataTypes.DATE(3), field: "triaged_at" },
      triageNote: { type: DataTypes.STRING(500), field: "triage_note" },
      status: DataTypes.ENUM("WAITING", "CALLED", "IN_PROGRESS", "COMPLETED", "NO_SHOW", "CANCELLED"),
      checkInAt: DataTypes.DATE,
      checkedInBy: { type: DataTypes.BIGINT.UNSIGNED, field: "checked_in_by" },
      calledAt: DataTypes.DATE,
      callCount: DataTypes.INTEGER,
      startedAt: DataTypes.DATE,
      finishedAt: DataTypes.DATE,
      postponedCount: DataTypes.INTEGER,
      sortAt: DataTypes.DATE(3),
    },
    { tableName: "visits" }
  );
  Visit.associate = (models) => {
    Visit.belongsTo(models.Appointment, { foreignKey: "bookingId", as: "booking" });
    Visit.belongsTo(models.Room, { foreignKey: "roomId", as: "room" });
    Visit.belongsTo(models.User, { foreignKey: "doctorId", as: "doctor" });
    Visit.belongsTo(models.Patient, { foreignKey: "patientProfileId", as: "profile" });
    Visit.hasMany(models.QueueEvent, { foreignKey: "ticketId", as: "events" });
    Visit.hasMany(models.VisitCall, { foreignKey: "visitId", as: "calls" });
    Visit.hasOne(models.Invoice, { foreignKey: "visitId", as: "invoice" });
    Visit.hasOne(models.Encounter, { foreignKey: "visitId", as: "encounter" });
  };
  return Visit;
};
