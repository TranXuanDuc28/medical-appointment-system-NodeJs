/**
 * Logger tối giản có mức độ (thay console.log rải rác).
 *   LOG_LEVEL = silent | error | warn | info (mặc định) | debug
 * Mỗi dòng có thời gian ISO + mức; vẫn ghi ra stdout/stderr như console nên Docker/PM2 gom log như cũ.
 * Khi chạy dưới `node --test` (NODE_TEST_CONTEXT) mặc định chỉ hiện warn/error cho đỡ nhiễu; đặt LOG_LEVEL để ghi đè.
 */
const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

const threshold = () => {
  const raw = (process.env.LOG_LEVEL || (process.env.NODE_TEST_CONTEXT ? "warn" : "info")).toLowerCase();
  return LEVELS[raw] === undefined ? LEVELS.info : LEVELS[raw];
};

const emit = (level, sink, args) => {
  if (LEVELS[level] > threshold()) return;
  sink.call(console, `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)}`, ...args);
};

const logger = {
  error: (...a) => emit("error", console.error, a),
  warn: (...a) => emit("warn", console.warn, a),
  info: (...a) => emit("info", console.log, a),
  debug: (...a) => emit("debug", console.log, a),
};

module.exports = logger;
module.exports.LEVELS = LEVELS;
