const logger = require("../utils/logger");
const settings = require("../services/settingsService");
const audit = require("../services/auditService");
const { QueueError } = require("../services/queue/queueRules");

const handle = (fn) => async (req, res) => {
  try {
    const data = await fn(req);
    return res.status(200).json({ errCode: 0, errMessage: "OK", data });
  } catch (e) {
    if (e instanceof QueueError) return res.status(e.status).json({ errCode: e.status, errMessage: e.message, reason: e.code });
    logger.error("[Settings controller]", e);
    return res.status(500).json({ errCode: -1, errMessage: "Lỗi từ server!" });
  }
};

/** Danh sách tham số vận hành kèm giá trị đang dùng, mặc định, khoảng cho phép. */
const list = handle(async () => ({ settings: await settings.getAll() }));

/** Cập nhật: body { changes: { KEY: số | null } } (null = về mặc định). */
const update = handle(async (req) => {
  const r = await settings.update({ changes: req.body && req.body.changes, actor: req.user });
  audit.log({ req, action: "SETTINGS_UPDATE", resource: "settings", meta: { changes: req.body.changes } });
  return r;
});

module.exports = { list, update };
