"use strict";
/** Nhật ký dời lịch hẹn: mỗi dòng là một lần dời (từ ngày/giờ nào sang ngày/giờ nào, ai thực hiện). */
module.exports = (sequelize, DataTypes) => {
  const AppointmentReschedule = sequelize.define(
    "AppointmentReschedule",
    {
      appointmentId: { type: DataTypes.BIGINT.UNSIGNED, field: "appointment_id" },
      fromDate: { type: DataTypes.DATEONLY, field: "from_date" },
      fromTime: { type: DataTypes.STRING(32), field: "from_time" },
      toDate: { type: DataTypes.DATEONLY, field: "to_date" },
      toTime: { type: DataTypes.STRING(32), field: "to_time" },
      byUserId: { type: DataTypes.BIGINT.UNSIGNED, field: "by_user_id" },
    },
    { tableName: "appointment_reschedules", updatedAt: false }
  );
  return AppointmentReschedule;
};
