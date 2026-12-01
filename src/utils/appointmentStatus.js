/**
 * TRẠNG THÁI LỊCH HẸN (v3 pha 3): thay dãy mã S1–S6 trộn ba vòng đời bằng
 *   - status        : vòng đời ĐẶT LỊCH   HELD → CONFIRMED → FULFILLED | CANCELLED | EXPIRED | NO_SHOW
 *   - billing_stage : giai đoạn THU TIỀN tạm thời của luồng cũ  NONE → EXAMINED → UNPAID → PAID
 *                     (CỘT TẠM: pha 5 chuyển sang hoá đơn `invoices` rồi bỏ cột này và các hàm tương thích bên dưới)
 *
 * Các hàm `legacy*` cho phép phần code của luồng cũ (bác sĩ lập đơn → thu ngân) và lớp API tương thích giữ nguyên logic theo mã S-cũ
 * trong lúc bảng đã dùng mô hình mới. Chúng bị gỡ cùng lớp tương thích ở pha 5–6.
 */
const { Op } = require("sequelize");

const STATUS = Object.freeze({
  HELD: "HELD", CONFIRMED: "CONFIRMED", FULFILLED: "FULFILLED", CANCELLED: "CANCELLED", EXPIRED: "EXPIRED", NO_SHOW: "NO_SHOW",
});
const BILLING = Object.freeze({ NONE: "NONE", EXAMINED: "EXAMINED", UNPAID: "UNPAID", PAID: "PAID" });

/** Trạng thái đang GIỮ CHỖ trong slot (HELD chỉ tính khi chưa hết hạn giữ chỗ — xem bookingService.activeWhere). */
const HOLDING = [STATUS.HELD, STATUS.CONFIRMED, STATUS.FULFILLED];
/** Chuỗi nghiệp vụ: lịch đã xác nhận trở đi mới là quan hệ điều trị. */
const TREATING = [STATUS.CONFIRMED, STATUS.FULFILLED];

// mã cũ <-> (status, billingStage)
const FROM_LEGACY = {
  S1: { status: STATUS.HELD, billingStage: BILLING.NONE },
  S2: { status: STATUS.CONFIRMED, billingStage: BILLING.NONE },
  S3: { status: STATUS.FULFILLED, billingStage: BILLING.EXAMINED },
  S4: { status: STATUS.CANCELLED, billingStage: BILLING.NONE },
  S5: { status: STATUS.FULFILLED, billingStage: BILLING.PAID },
  S6: { status: STATUS.FULFILLED, billingStage: BILLING.UNPAID },
};

const LEGACY_LABELS = {
  S1: { keyMap: "S1", valueEn: "New", valueVi: "Lịch hẹn mới" },
  S2: { keyMap: "S2", valueEn: "Confirmed", valueVi: "Đã xác nhận" },
  S3: { keyMap: "S3", valueEn: "Done", valueVi: "Đã khám xong" },
  S4: { keyMap: "S4", valueEn: "Cancel", valueVi: "Đã hủy" },
  S5: { keyMap: "S5", valueEn: "Paid", valueVi: "Đã thanh toán" },
  S6: { keyMap: "S6", valueEn: "UnPaid", valueVi: "Chưa thanh toán" },
};

/** (status, billingStage) -> mã cũ S1–S6 (hiển thị cho giao diện cũ). */
const legacyCodeOf = (row) => {
  if (!row) return null;
  const { status, billingStage } = row;
  switch (status) {
    case STATUS.HELD: return "S1";
    case STATUS.CONFIRMED: return "S2";
    case STATUS.FULFILLED:
      return billingStage === BILLING.PAID ? "S5" : billingStage === BILLING.UNPAID ? "S6" : "S3";
    default: return "S4"; // CANCELLED, EXPIRED, NO_SHOW
  }
};

/** Mã cũ -> trường cập nhật {status, billingStage}. */
const legacyUpdate = (code) => {
  const m = FROM_LEGACY[code];
  if (!m) throw new Error(`Mã trạng thái cũ không hợp lệ: ${code}`);
  return { ...m };
};

/**
 * Điều kiện where tương đương \`statusId IN (codes)\` của mô hình cũ.
 * Trả về object có khoá [Op.or] — chỉ dùng được MỘT lần trong cùng một where (không trộn với [Op.or] khác).
 */
const legacyWhere = (codes) => ({ [Op.or]: codes.map((c) => legacyUpdate(c)) });

/** Lý do huỷ -> trạng thái đích (HOLD_EXPIRED → EXPIRED, NO_SHOW → NO_SHOW, còn lại CANCELLED). */
const statusForCancel = (reason) => (reason === "HOLD_EXPIRED" ? STATUS.EXPIRED : reason === "NO_SHOW" ? STATUS.NO_SHOW : STATUS.CANCELLED);

module.exports = { STATUS, BILLING, HOLDING, TREATING, LEGACY_LABELS, legacyCodeOf, legacyUpdate, legacyWhere, statusForCancel };
