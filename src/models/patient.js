"use strict";
/** Người được khám (v3 pha 1). Không bắt buộc có tài khoản; tài khoản nào quản lý hồ sơ nằm ở account_patients. */
module.exports = (sequelize, DataTypes) => {
  const Patient = sequelize.define(
    "Patient",
    {
      fullName: DataTypes.STRING(200),
      dateOfBirth: DataTypes.DATEONLY,
      gender: { type: DataTypes.STRING(32), field: "gender_code" },
      phoneNumber: DataTypes.STRING,
      address: DataTypes.STRING,
      insuranceNumber: DataTypes.STRING(32),
      bloodType: DataTypes.ENUM("A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"),
      allergies: DataTypes.TEXT,
      chronicConditions: DataTypes.TEXT,
    },
    { tableName: "patients", paranoid: true }
  );
  Patient.associate = (models) => {
    Patient.hasMany(models.AccountPatient, { foreignKey: "patientId", as: "accountLinks" });
  };
  return Patient;
};
