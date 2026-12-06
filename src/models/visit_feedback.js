"use strict";
/** Đánh giá sau khám của người đặt lịch cho một lượt khám đã hoàn thành (tối đa một đánh giá / lượt khám). */
module.exports = (sequelize, DataTypes) => {
  const VisitFeedback = sequelize.define(
    "VisitFeedback",
    {
      visitId: { type: DataTypes.BIGINT.UNSIGNED, field: "visit_id" },
      userId: { type: DataTypes.BIGINT.UNSIGNED, field: "user_id" },
      doctorId: { type: DataTypes.BIGINT.UNSIGNED, field: "doctor_id" },
      rating: DataTypes.TINYINT.UNSIGNED,
      waitRating: { type: DataTypes.TINYINT.UNSIGNED, field: "wait_rating" },
      doctorRating: { type: DataTypes.TINYINT.UNSIGNED, field: "doctor_rating" },
      comment: DataTypes.STRING(1000),
    },
    { tableName: "visit_feedback" }
  );
  VisitFeedback.associate = (models) => {
    VisitFeedback.belongsTo(models.Visit, { foreignKey: "visitId", as: "visit" });
  };
  return VisitFeedback;
};
