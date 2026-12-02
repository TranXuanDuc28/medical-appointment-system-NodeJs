"use strict";
/** Khung giờ khám (T1..T8) với giờ bắt đầu/kết thúc kiểu TIME và ca (v3 pha 2; thay JSON meta trong reference_codes). Khoá = mã khung giờ. */
module.exports = (sequelize, DataTypes) => {
  const TimeSlot = sequelize.define(
    "TimeSlot",
    {
      code: { type: DataTypes.STRING(32), primaryKey: true },
      startTime: { type: DataTypes.TIME, field: "start_time" },
      endTime: { type: DataTypes.TIME, field: "end_time" },
      shift: DataTypes.ENUM("MORNING", "AFTERNOON"),
      sortOrder: { type: DataTypes.INTEGER.UNSIGNED, field: "sort_order" },
    },
    { tableName: "time_slots", timestamps: false }
  );
  return TimeSlot;
};
