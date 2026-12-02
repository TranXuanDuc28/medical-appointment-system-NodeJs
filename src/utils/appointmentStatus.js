/**
 * TRẠNG THÁI LỊCH HẸN (v3): chỉ vòng đời ĐẶT LỊCH
 *   HELD → CONFIRMED → FULFILLED | CANCELLED | EXPIRED | NO_SHOW
 * Trạng thái THU TIỀN không còn ở lịch hẹn: nằm ở hoá đơn (invoices.status) gắn với lượt khám (pha 5a; cột tạm billing_stage đã bỏ).
 *
 * Các hàm dưới đây chỉ phục vụ lớp API tương thích với giao diện cũ (mã S1–S6), bỏ cùng lớp legacy* ở pha 6:
 *   S1 HELD · S2 CONFIRMED · S3 FULFILLED · S4 CANCELLED/EXPIRED/NO_SHOW; S5/S6 (đã/chưa thanh toán) do lớp tương thích suy ra từ hoá đơn.
 */
const STATUS = Object.freeze({
  HELD: "HELD", CONFIRMED: "CONFIRMED", FULFILLED: "FULFILLED", CANCELLED: "CANCELLED", EXPIRED: "EXPIRED", NO_SHOW: "NO_SHOW",
});

/** Trạng thái đang GIỮ CHỖ trong slot (HELD chỉ tính khi chưa hết hạn giữ chỗ — xem bookingService.activeWhere). */
const HOLDING = [STATUS.HELD, STATUS.CONFIRMED, STATUS.FULFILLED];
/** Lịch đã xác nhận trở đi mới là quan hệ điều trị. */
const TREATING = [STATUS.CONFIRMED, STATUS.FULFILLED];

const LEGACY_LABELS = {
  S1: { keyMap: "S1", valueEn: "New", valueVi: "Lịch hẹn mới" },
  S2: { keyMap: "S2", valueEn: "Confirmed", valueVi: "Đã xác nhận" },
  S3: { keyMap: "S3", valueEn: "Done", valueVi: "Đã khám xong" },
  S4: { keyMap: "S4", valueEn: "Cancel", valueVi: "Đã hủy" },
  S5: { keyMap: "S5", valueEn: "Paid", valueVi: "Đã thanh toán" },
  S6: { keyMap: "S6", valueEn: "UnPaid", valueVi: "Chưa thanh toán" },
};

/** status -> mã S cũ (FULFILLED = S3; lớp tương thích đổi thành S5/S6 khi biết hoá đơn). */
const legacyCodeOf = (row) => {
  if (!row) return null;
  switch (row.status) {
    case STATUS.HELD: return "S1";
    case STATUS.CONFIRMED: return "S2";
    case STATUS.FULFILLED: return "S3";
    default: return "S4"; // CANCELLED, EXPIRED, NO_SHOW
  }
};

/** Mã S cũ -> status mới (để code/test cũ còn đặt statusId). S3/S5/S6 đều là FULFILLED. */
const FROM_LEGACY = { S1: STATUS.HELD, S2: STATUS.CONFIRMED, S3: STATUS.FULFILLED, S4: STATUS.CANCELLED, S5: STATUS.FULFILLED, S6: STATUS.FULFILLED };
const legacyStatus = (code) => {
  const s = FROM_LEGACY[code];
  if (!s) throw new Error(`Mã trạng thái cũ không hợp lệ: ${code}`);
  return s;
};

/** Lý do huỷ -> trạng thái đích (HOLD_EXPIRED → EXPIRED, NO_SHOW → NO_SHOW, còn lại CANCELLED). */
const statusForCancel = (reason) => (reason === "HOLD_EXPIRED" ? STATUS.EXPIRED : reason === "NO_SHOW" ? STATUS.NO_SHOW : STATUS.CANCELLED);

module.exports = { STATUS, HOLDING, TREATING, LEGACY_LABELS, legacyCodeOf, legacyStatus, statusForCancel };
