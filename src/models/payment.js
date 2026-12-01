"use strict";
/** Hoá đơn/thanh toán (cũ: cashiers). 1 hoá đơn / booking, hoặc 1 hoá đơn / vé vãng lai. */
module.exports = (sequelize, DataTypes) => {
  const Payment = sequelize.define(
    "Payment",
    {
      bookingId: DataTypes.BIGINT.UNSIGNED,
      queueTicketId: DataTypes.BIGINT.UNSIGNED, // hoá đơn của vé vãng lai (không có booking)
      cashier: { type: DataTypes.STRING, field: "cashier_name" },
      amount: DataTypes.DECIMAL(12, 0),
      paymentMethod: DataTypes.STRING(20),
      paidAt: DataTypes.DATE,
      gatewayRef: DataTypes.STRING(64),
      description: DataTypes.TEXT,
    },
    { tableName: "payments" }
  );
  Payment.associate = (models) => {
    Payment.belongsTo(models.Appointment, { foreignKey: "bookingId", as: "booking" });
  };
  return Payment;
};
