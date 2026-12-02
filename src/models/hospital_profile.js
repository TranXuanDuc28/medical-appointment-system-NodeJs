"use strict";
/** Bệnh viện duy nhất (v3 pha 6b): bảng chỉ có đúng một dòng id = 1 (CHECK ở CSDL). */
module.exports = (sequelize, DataTypes) => {
  const HospitalProfile = sequelize.define(
    "HospitalProfile",
    {
      id: { type: DataTypes.TINYINT.UNSIGNED, primaryKey: true, autoIncrement: false, defaultValue: 1 },
      image: DataTypes.BLOB("long"),
      phoneNumber: DataTypes.STRING,
      isActive: DataTypes.BOOLEAN,
    },
    { tableName: "hospital_profile" }
  );
  HospitalProfile.associate = (models) => {
    HospitalProfile.hasMany(models.HospitalProfileTranslation, { foreignKey: "hospitalId", as: "translations" });
  };
  return HospitalProfile;
};
