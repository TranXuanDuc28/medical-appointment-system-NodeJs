"use strict";
/** Danh mục lý do ưu tiên (v3 pha 4a): cao tuổi, trẻ nhỏ, thai phụ, khuyết tật, khác, cấp cứu. */
module.exports = (sequelize, DataTypes) => {
  const PriorityReason = sequelize.define(
    "PriorityReason",
    {
      code: { type: DataTypes.STRING(32), primaryKey: true },
      nameVi: { type: DataTypes.STRING(120), field: "name_vi" },
      nameEn: { type: DataTypes.STRING(120), field: "name_en" },
      kind: DataTypes.ENUM("PRIORITY", "EMERGENCY"),
      autoByAge: { type: DataTypes.BOOLEAN, field: "auto_by_age" },
      sortOrder: { type: DataTypes.SMALLINT, field: "sort_order" },
    },
    { tableName: "priority_reasons", timestamps: false }
  );
  return PriorityReason;
};
