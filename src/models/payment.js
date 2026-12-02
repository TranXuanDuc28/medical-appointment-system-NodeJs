"use strict";
/** Giao dịch thanh toán của một hoá đơn (v3 pha 5a). gateway_ref UNIQUE chống xử lý trùng webhook PayOS/Casso. */
module.exports = (sequelize, DataTypes) => {
  const Payment = sequelize.define(
    "Payment",
    {
      invoiceId: { type: DataTypes.BIGINT.UNSIGNED, field: "invoice_id" },
      method: DataTypes.STRING(20),
      amount: DataTypes.DECIMAL(12, 0),
      paidAt: { type: DataTypes.DATE, field: "paid_at" },
      cashierName: { type: DataTypes.STRING, field: "cashier_name" },
      cashierId: { type: DataTypes.BIGINT.UNSIGNED, field: "cashier_id" },
      gatewayRef: { type: DataTypes.STRING(64), field: "gateway_ref" },
      note: DataTypes.STRING(500),
    },
    { tableName: "payments", updatedAt: false }
  );
  Payment.associate = (models) => {
    Payment.belongsTo(models.Invoice, { foreignKey: "invoiceId", as: "invoice" });
  };
  return Payment;
};
