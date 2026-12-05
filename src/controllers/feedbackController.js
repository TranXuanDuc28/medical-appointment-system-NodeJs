const logger = require("../utils/logger");
const feedback = require("../services/feedbackService");
const { QueueError } = require("../services/queue/queueRules");

const handle = (fn) => async (req, res) => {
  try {
    return res.status(200).json({ errCode: 0, errMessage: "OK", data: await fn(req) });
  } catch (e) {
    if (e instanceof QueueError) {
      return res.status(e.status).json({ errCode: e.status === 404 ? 2 : e.status === 403 ? 403 : 1, errMessage: e.message, reason: e.code });
    }
    logger.error("[Feedback]", e);
    return res.status(500).json({ errCode: -1, errMessage: "Lỗi từ server!" });
  }
};

/** POST /api/feedback {visitId, rating, waitRating?, doctorRating?, comment?} – chủ lịch hẹn đánh giá lượt khám đã xong */
const submit = handle(async (req) => feedback.submit({ userId: req.user.id, ...(req.body || {}) }));
/** GET /api/feedback/pending – các lượt khám đã xong của tôi chưa đánh giá */
const pending = handle(async (req) => feedback.listPending({ userId: req.user.id }));
/** GET /api/feedback/summary?from=&to= – tổng hợp (analytics:read) */
const summary = handle(async (req) => feedback.getSummary({ from: req.query.from, to: req.query.to }));

module.exports = { submit, pending, summary };
