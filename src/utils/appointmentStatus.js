/**
 * TRẠNG THÁI LỊCH HẸN (v3): chỉ vòng đời ĐẶT LỊCH
 *   HELD → CONFIRMED → FULFILLED | CANCELLED | EXPIRED | NO_SHOW
 * Trạng thái THU TIỀN không còn ở lịch hẹn: nằm ở hoá đơn (invoices.status) gắn với lượt khám (pha 5a; cột tạm billing_stage đã bỏ).
 *
 */
const STATUS = Object.freeze({
  HELD: "HELD", CONFIRMED: "CONFIRMED", FULFILLED: "FULFILLED", CANCELLED: "CANCELLED", EXPIRED: "EXPIRED", NO_SHOW: "NO_SHOW",
});

/** Trạng thái đang GIỮ CHỖ trong slot (HELD chỉ tính khi chưa hết hạn giữ chỗ — xem bookingService.activeWhere). */
const HOLDING = [STATUS.HELD, STATUS.CONFIRMED, STATUS.FULFILLED];
/** Lịch đã xác nhận trở đi mới là quan hệ điều trị. */
const TREATING = [STATUS.CONFIRMED, STATUS.FULFILLED];

/** Nhãn tiếng Việt hiển thị cho bệnh nhân (API trả cả mã status lẫn nhãn). */
const LABELS_VI = Object.freeze({
  HELD: "Chờ xác nhận", CONFIRMED: "Đã xác nhận", FULFILLED: "Đã khám xong", CANCELLED: "Đã hủy", EXPIRED: "Hết hạn giữ chỗ", NO_SHOW: "Vắng mặt",
});

/** Lý do huỷ -> trạng thái đích (HOLD_EXPIRED → EXPIRED, NO_SHOW → NO_SHOW, còn lại CANCELLED). */
const statusForCancel = (reason) => (reason === "HOLD_EXPIRED" ? STATUS.EXPIRED : reason === "NO_SHOW" ? STATUS.NO_SHOW : STATUS.CANCELLED);

module.exports = { STATUS, HOLDING, TREATING, LABELS_VI, statusForCancel };
