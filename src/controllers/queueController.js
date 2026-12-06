const logger = require("../utils/logger");
const queue = require("../services/queue/queueService");
const analytics = require("../services/queue/queueAnalytics");
const etaAccuracy = require("../services/ai/etaAccuracy");
const audit = require("../services/auditService");
const { QueueError } = require("../services/queue/queueRules");
const billing = require("../services/queue/queueBilling");

/** Bọc handler: QueueError -> HTTP status + errCode; lỗi lạ -> 500 (không lộ chi tiết). */
const handle = (fn) => async (req, res) => {
  try {
    const data = await fn(req);
    return res.status(200).json({ errCode: 0, errMessage: "OK", data });
  } catch (e) {
    if (e instanceof QueueError) {
      return res.status(e.status).json({ errCode: e.status === 404 ? 2 : e.status === 403 ? 403 : 1, errMessage: e.message, reason: e.code });
    }
    logger.error("[Queue]", e);
    return res.status(500).json({ errCode: -1, errMessage: "Lỗi từ server!" });
  }
};

const idOf = (req) => Number(req.params.id);
const actorOf = (req) => req.user;

const checkIn = handle(async (req) => {
  const b = req.body || {};
  return queue.checkIn({ bookingId: b.bookingId ? Number(b.bookingId) : null, code: b.code, actor: actorOf(req) });
});
const todayBookings = handle(async (req) =>
  queue.getTodayBookings({ q: req.query.q, status: req.query.status, actor: actorOf(req) })
);
const todayTickets = handle(async (req) =>
  queue.getTodayTickets({ source: req.query.source, q: req.query.q, actor: actorOf(req) })
);
const walkIn = handle(async (req) => {
  const b = req.body || {};
  const ticket = await queue.createWalkIn({
    doctorId: b.doctorId ? Number(b.doctorId) : null,
    specialtyId: b.specialtyId ? Number(b.specialtyId) : null,
    name: b.fullName || b.name,
    phone: b.phone,
    dateOfBirth: b.dateOfBirth,
    gender: b.gender,
    reason: b.reason || b.symptoms,
    patientId: b.patientId ? Number(b.patientId) : null,
    priority: b.priority,
    actor: actorOf(req),
  });
  audit.log({ req, action: "QUEUE_WALK_IN", resource: "queue-ticket", resourceId: ticket.id });
  return ticket;
});
const searchPatients = handle(async (req) => queue.searchPatients({ q: req.query.q, actor: actorOf(req) }));
const suggestWalkIn = handle(async (req) =>
  queue.suggestWalkInDoctors({ specialtyId: Number(req.query.specialtyId) || null, priority: req.query.priority || "NORMAL", actor: actorOf(req) }));
const heatmap = handle(async (req) =>
  analytics.getHeatmap({ date: req.query.date }));
const stats = handle(async (req) =>
  analytics.getStats({ from: req.query.from, to: req.query.to }));
const etaAccuracyReport = handle(async (req) =>
  etaAccuracy.getEtaAccuracy({ from: req.query.from, to: req.query.to }));
const callNext = handle(async (req) => queue.callNext({ doctorId: (req.body || {}).doctorId, actor: actorOf(req) }));
const call = handle(async (req) => queue.callTicket({ ticketId: idOf(req), actor: actorOf(req) }));
const start = handle(async (req) => queue.startTicket({ ticketId: idOf(req), actor: actorOf(req) }));
const finish = handle(async (req) => queue.finishTicket({ ticketId: idOf(req), actor: actorOf(req), encounter: req.body && typeof req.body.encounter === "object" ? req.body.encounter : undefined }));
const noShow = handle(async (req) => queue.markNoShow({ ticketId: idOf(req), actor: actorOf(req) }));
const postpone = handle(async (req) => queue.postpone({ ticketId: idOf(req), actor: actorOf(req) }));
const transfer = handle(async (req) => {
  const b = req.body || {};
  const ticket = await queue.transferTicket({ ticketId: idOf(req), toDoctorId: b.toDoctorId ? Number(b.toDoctorId) : null, reason: b.reason, actor: actorOf(req) });
  audit.log({ req, action: "QUEUE_TRANSFER", resource: "queue-ticket", resourceId: ticket.id, meta: { reason: b.reason, toDoctorId: ticket.doctorId } });
  return ticket;
});
const cancel = handle(async (req) => queue.cancel({ ticketId: idOf(req), actor: actorOf(req) }));
const emergency = handle(async (req) => {
  const ticket = await queue.emergency({ ticketId: idOf(req), reason: (req.body || {}).reason, actor: actorOf(req) });
  audit.log({ req, action: "QUEUE_EMERGENCY", resource: "queue-ticket", resourceId: ticket.id, meta: { reason: req.body.reason } });
  return ticket;
});

const doctorBoard = handle(async (req) =>
  queue.getDoctorBoard({ doctorId: req.query.doctorId ? Number(req.query.doctorId) : req.user.id, date: req.query.date, actor: actorOf(req) }));
const triageList = handle(async (req) => queue.getTriageList({ actor: actorOf(req) }));
const walkInBills = handle(async (req) => billing.listWalkInBills({ date: req.query.date, actor: actorOf(req) }));
const invoices = handle(async (req) => billing.listInvoices({ date: req.query.date, status: req.query.status, source: req.query.source, actor: actorOf(req) }));
const payInvoice = handle(async (req) => {
  const b = req.body || {};
  const r = await billing.payInvoiceByCashier({ invoiceId: idOf(req), amount: b.amount, method: b.method || "CASH", actor: actorOf(req) });
  audit.log({ req, action: "INVOICE_PAY", resource: "invoice", resourceId: r.invoiceId, meta: { amount: r.amount, method: r.paymentMethod } });
  return r;
});
const billWalkIn = handle(async (req) => {
  const b = req.body || {};
  const r = await billing.billWalkIn({ ticketId: idOf(req), amount: b.amount, method: b.method || "CASH", actor: actorOf(req) });
  audit.log({ req, action: "QUEUE_WALKIN_BILL", resource: "queue-ticket", resourceId: r.ticketId, meta: { amount: r.amount, method: r.paymentMethod } });
  return r;
});
const myTickets = handle(async (req) => queue.getMyTickets({ userId: req.user.id }));
const roomDisplay = handle(async (req) => queue.getRoomDisplay({ roomId: Number(req.params.roomId), date: req.query.date }));

/* ---- TTS tiếng Việt cho màn hình TV (cache RAM, đọc rõ mã phòng/số thứ tự trên mọi trình duyệt) ---- */
const TTS_CACHE_MAX = 150;
const ttsCache = new Map();

/** Đọc tách từng chữ số cho mã phiếu kiểu P101-003 -> "P 1 0 1, 0 0 3" để giọng tiếng Việt phát âm tự nhiên. */
const formatSpokenText = (raw) =>
  String(raw || "")
    .trim()
    .replace(/\b([A-Za-z]+)(\d+)-(\d+)\b/g, (_, p, a, b) => `${p} ${a.split("").join(" ")}, ${b.split("").join(" ")}`)
    .replace(/\b([A-Za-z]+)-(\d+)\b/g, (_, p, b) => `${p}, ${b.split("").join(" ")}`);

const tts = async (req, res) => {
  const raw = String((req.query && req.query.text) || "").trim();
  if (!raw || raw.length > 200) {
    return res.status(400).json({ errCode: 1, errMessage: "Thiếu nội dung đọc hoặc vượt quá 200 ký tự" });
  }
  const spoken = formatSpokenText(raw);
  const cached = ttsCache.get(spoken);
  if (cached) {
    res.set("Content-Type", "audio/mpeg");
    res.set("Cache-Control", "private, max-age=3600");
    return res.status(200).send(cached);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=vi&client=tw-ob&q=${encodeURIComponent(spoken)}`;
    const upstream = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    clearTimeout(timer);
    if (!upstream.ok) {
      return res.status(502).json({ errCode: -1, errMessage: "Không tạo được âm thanh tiếng Việt" });
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (!buf.length) {
      return res.status(502).json({ errCode: -1, errMessage: "Dữ liệu âm thanh rỗng" });
    }
    if (ttsCache.size >= TTS_CACHE_MAX) {
      const oldest = ttsCache.keys().next().value;
      ttsCache.delete(oldest);
    }
    ttsCache.set(spoken, buf);
    res.set("Content-Type", "audio/mpeg");
    res.set("Cache-Control", "private, max-age=3600");
    return res.status(200).send(buf);
  } catch (e) {
    clearTimeout(timer);
    logger.warn("[Queue TTS]", e.message);
    return res.status(503).json({ errCode: -1, errMessage: "Dịch vụ đọc giọng nói tạm thời không khả dụng" });
  }
};

const listRooms = handle(async (req) => queue.listRooms());
const createRoom = handle(async (req) => queue.createRoom(req.body || {}, actorOf(req)));
const updateRoom = handle(async (req) => queue.updateRoom(idOf(req), req.body || {}, actorOf(req)));
const assignRoom = handle(async (req) => queue.assignRoom(req.body || {}, actorOf(req)));

module.exports = {
  checkIn, todayBookings, todayTickets, walkIn, searchPatients, suggestWalkIn, heatmap, stats, etaAccuracyReport, callNext, call, start, finish, noShow, transfer, postpone, cancel, emergency,
  doctorBoard, triageList, walkInBills, invoices, payInvoice, billWalkIn, myTickets, roomDisplay, tts, listRooms, createRoom, updateRoom, assignRoom,
};
