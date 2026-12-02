"use strict";
/**
 * Slot khám của bác sĩ (v3 pha 2; bảng appointment_slots, trước đây schedules). workDate là DATE chuẩn ("YYYY-MM-DD"); API cũ dùng chuỗi ms -> utils/dateKey.
 * Thuộc tính JS giữ tên cũ: timeType (= time_code), maxNumber (= capacity). KHÔNG còn cột đếm `currentNumber` / trạng thái 'booked':
 * số chỗ đã đặt suy ra từ lịch hẹn đang giữ chỗ (bookingService.occupancyOfDay); `status` chỉ còn là thuộc tính ảo 'closed' | 'available' theo is_closed (chỉ có trên instance, không dùng được trong where).
 */
module.exports = (sequelize, DataTypes) => {
  const Schedule = sequelize.define(
    "Schedule",
    {
      doctorId: DataTypes.BIGINT.UNSIGNED,
      workDate: { type: DataTypes.DATEONLY, field: "work_date" },
      timeType: { type: DataTypes.STRING(32), field: "time_code" },
      maxNumber: { type: DataTypes.INTEGER, field: "capacity" },
      isClosed: { type: DataTypes.BOOLEAN, field: "is_closed" },
      roomId: DataTypes.BIGINT.UNSIGNED,
      status: {
        type: DataTypes.VIRTUAL,
        get() { return this.getDataValue("isClosed") ? "closed" : "available"; },
        set(v) { this.setDataValue("isClosed", v === "closed"); },
      },
    },
    { tableName: "appointment_slots" }
  );
  Schedule.associate = (models) => {
    Schedule.belongsTo(models.AllCode, { foreignKey: "timeType", targetKey: "keyMap", as: "timeTypeData", constraints: false });
    Schedule.belongsTo(models.TimeSlot, { foreignKey: "timeType", targetKey: "code", as: "timeSlot", constraints: false });
    Schedule.belongsTo(models.User, { foreignKey: "doctorId", targetKey: "id", as: "doctorData" });
    Schedule.belongsTo(models.Room, { foreignKey: "roomId", as: "room" });
  };
  return Schedule;
};
