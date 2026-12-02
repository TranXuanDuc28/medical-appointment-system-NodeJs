"use strict";
/** Hoá đơn của một lượt khám (v3 pha 5a): tối đa một hoá đơn / lượt khám; tổng = tổng các dòng. */
module.exports = (sequelize, DataTypes) => {
  const Invoice = sequelize.define(
    "Invoice",
    {
      visitId: { type: DataTypes.BIGINT.UNSIGNED, field: "visit_id" },
      status: DataTypes.ENUM("UNPAID", "PAID", "VOID"),
      total: DataTypes.DECIMAL(12, 0),
      issuedAt: { type: DataTypes.DATE, field: "issued_at" },
    },
    { tableName: "invoices" }
  );
  Invoice.associate = (models) => {
    Invoice.belongsTo(models.Visit, { foreignKey: "visitId", as: "visit" });
    Invoice.hasMany(models.InvoiceItem, { foreignKey: "invoiceId", as: "items" });
    Invoice.hasMany(models.Payment, { foreignKey: "invoiceId", as: "payments" });
  };
  return Invoice;
};
