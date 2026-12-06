/**
 * Bus sự kiện nội bộ của hàng đợi: queueService phát sau khi COMMIT, socket server lắng nghe và đẩy
 * tới các room (TV, bác sĩ, bệnh nhân). Tách riêng để service không phụ thuộc socket (dễ test).
 */
const logger = require("./logger");
const { EventEmitter } = require("events");

const bus = new EventEmitter();
bus.setMaxListeners(50);

const CHANGED = "queue:changed";
const NOTIFIED = "notification:created";

/** payload: { event, ticketId, roomId, doctorId, ticketDate, shift, patientUserId?, status } */
const emitChanged = (payload) => {
  try {
    bus.emit(CHANGED, payload);
  } catch (e) {
    logger.error("[QueueBus] listener lỗi:", e.message);
  }
};

/** payload: { userId, notification } – phát sau khi thông báo đã lưu DB; socket đẩy tới user:<id>. */
const emitNotified = (payload) => {
  try {
    bus.emit(NOTIFIED, payload);
  } catch (e) {
    logger.error("[Bus] listener thông báo lỗi:", e.message);
  }
};

module.exports = { bus, CHANGED, NOTIFIED, emitChanged, emitNotified };
