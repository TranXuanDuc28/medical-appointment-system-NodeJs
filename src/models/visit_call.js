"use strict";
/** Lịch sử gọi số của một lượt khám: ai gọi, lúc nào (v3 pha 4a). visit_id trỏ visits. */
module.exports = (sequelize, DataTypes) => {
  const VisitCall = sequelize.define(
    "VisitCall",
    {
      visitId: { type: DataTypes.BIGINT.UNSIGNED, field: "visit_id" },
      calledAt: { type: DataTypes.DATE(3), field: "called_at" },
      calledBy: { type: DataTypes.BIGINT.UNSIGNED, field: "called_by" },
      channel: DataTypes.ENUM("DOCTOR", "SYSTEM"),
    },
    { tableName: "visit_calls", timestamps: false }
  );
  return VisitCall;
};
