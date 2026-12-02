"use strict";
module.exports = (sequelize, DataTypes) => {
  const T = sequelize.define(
    "HospitalProfileTranslation",
    {
      hospitalId: { type: DataTypes.TINYINT.UNSIGNED, defaultValue: 1 },
      lang: DataTypes.CHAR(2),
      name: DataTypes.STRING,
      address: DataTypes.STRING,
      description: DataTypes.TEXT("medium"),
      contentMarkdown: DataTypes.TEXT("medium"),
      contentHtml: DataTypes.TEXT("medium"),
    },
    { tableName: "hospital_profile_translations" }
  );
  T.associate = (models) => {
    T.belongsTo(models.HospitalProfile, { foreignKey: "hospitalId", as: "hospital" });
  };
  return T;
};
