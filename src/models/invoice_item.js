"use strict";
/** Dòng hoá đơn: EXAM / MEDICINE / TEST / OTHER. line_total là cột sinh (số lượng × đơn giá) — chỉ đọc. */
module.exports = (sequelize, DataTypes) => {
  const InvoiceItem = sequelize.define(
    "InvoiceItem",
    {
      invoiceId: { type: DataTypes.BIGINT.UNSIGNED, field: "invoice_id" },
      kind: DataTypes.ENUM("EXAM", "MEDICINE", "TEST", "OTHER"),
      description: DataTypes.STRING(255),
      quantity: DataTypes.INTEGER.UNSIGNED,
      unitPrice: { type: DataTypes.DECIMAL(12, 0), field: "unit_price" },
      lineTotal: { type: DataTypes.DECIMAL(14, 0), field: "line_total" },
    },
    { tableName: "invoice_items", timestamps: false }
  );
  InvoiceItem.associate = (models) => {
    InvoiceItem.belongsTo(models.Invoice, { foreignKey: "invoiceId", as: "invoice" });
  };
  return InvoiceItem;
};
