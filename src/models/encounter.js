"use strict";
/** Bệnh án của một lượt khám (v3 pha 5b; thay medical_records): tối đa một bệnh án / lượt khám. document = PDF đơn thuốc (base64). */
module.exports = (sequelize, DataTypes) => {
  const Encounter = sequelize.define(
    "Encounter",
    {
      visitId: { type: DataTypes.BIGINT.UNSIGNED, field: "visit_id" },
      doctorId: { type: DataTypes.BIGINT.UNSIGNED, field: "doctor_id" },
      diagnosis: DataTypes.TEXT,
      clinicalExam: { type: DataTypes.TEXT, field: "clinical_exam" },
      detailExam: { type: DataTypes.TEXT, field: "detail_exam" },
      conclusion: DataTypes.TEXT,
      advice: DataTypes.TEXT,
      allergy: DataTypes.TEXT,
      document: DataTypes.BLOB("long"),
    },
    { tableName: "encounters" }
  );
  Encounter.associate = (models) => {
    Encounter.belongsTo(models.Visit, { foreignKey: "visitId", as: "visit" });
    Encounter.belongsTo(models.User, { foreignKey: "doctorId", as: "doctorData" });
    Encounter.hasMany(models.PrescriptionItem, { foreignKey: "encounterId", as: "items" });
  };
  return Encounter;
};
