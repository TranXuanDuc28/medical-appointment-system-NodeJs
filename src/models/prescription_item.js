"use strict";
/** Dòng đơn thuốc của bệnh án (v3 pha 5b). medicine_id tham chiếu danh mục thuốc nếu chọn từ danh mục; name là bản chụp tên lúc kê. */
module.exports = (sequelize, DataTypes) => {
  const PrescriptionItem = sequelize.define(
    "PrescriptionItem",
    {
      encounterId: { type: DataTypes.BIGINT.UNSIGNED, field: "encounter_id" },
      medicineId: { type: DataTypes.BIGINT.UNSIGNED, field: "medicine_id" },
      name: DataTypes.STRING(255),
      quantity: DataTypes.INTEGER.UNSIGNED,
      unitPrice: { type: DataTypes.DECIMAL(12, 0), field: "unit_price" },
      dosage: DataTypes.STRING(255),
      instruction: DataTypes.STRING(500),
      sortOrder: { type: DataTypes.INTEGER.UNSIGNED, field: "sort_order" },
    },
    { tableName: "prescription_items", timestamps: false }
  );
  PrescriptionItem.associate = (models) => {
    PrescriptionItem.belongsTo(models.Encounter, { foreignKey: "encounterId", as: "encounter" });
    PrescriptionItem.belongsTo(models.Medicine, { foreignKey: "medicineId", as: "medicine" });
  };
  return PrescriptionItem;
};
