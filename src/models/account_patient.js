"use strict";
/** Liên kết "tài khoản nào quản lý hồ sơ bệnh nhân nào" (bản thân / con / cha mẹ...). Mỗi tài khoản có đúng 1 liên kết SELF. */
module.exports = (sequelize, DataTypes) => {
  const AccountPatient = sequelize.define(
    "AccountPatient",
    {
      userId: DataTypes.BIGINT.UNSIGNED,
      patientId: DataTypes.BIGINT.UNSIGNED,
      relationship: DataTypes.ENUM("SELF", "CHILD", "PARENT", "SPOUSE", "OTHER"),
    },
    { tableName: "account_patients", updatedAt: false }
  );
  AccountPatient.associate = (models) => {
    AccountPatient.belongsTo(models.User, { foreignKey: "userId", as: "user" });
    AccountPatient.belongsTo(models.Patient, { foreignKey: "patientId", as: "patient" });
  };
  return AccountPatient;
};
