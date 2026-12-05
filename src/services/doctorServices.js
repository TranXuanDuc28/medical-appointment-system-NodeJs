const logger = require("../utils/logger");
import { Op } from "sequelize";
import db from "../models";
require("dotenv").config();
import _ from "lodash";
import emailServices from "./emailServices";
import moment from "moment";
const { getOnlineUsers } = require("../socket/onlineUsers");
const payOS = require("../config/payos");
const { sendPushNotification } = require("../config/firebase");
const { getTokens } = require("./deviceTokenService");
const { msToDate, dateToMs } = require("../utils/dateKey");
const { STATUS: AP } = require("../utils/appointmentStatus");
const billing = require("./billingService");
const encounterService = require("./encounterService");
const queueEngine = require("./queue/queueService");
const { bookingOf, scheduleOf } = require("../utils/contentShapes");
const {
  imageToString,
  loadDoctorBundle,
  doctorInforShape,
  markdownShape,
  priceNumber,
} = require("../utils/doctorShapes");

const path = require("path");
const ejs = require("ejs");
// Sức chứa mỗi khung giờ. Trước đây biến môi trường thiếu => cột NULL (lỗi cấu hình); v2 yêu cầu >= 1 nên mặc định 10.
const getMaxNumberSchedule = () => {
  const n = Number(process.env.MAX_NUMBER_SCHEDULE);
  return Number.isInteger(n) && n >= 1 ? n : 10;
};
import fetch from "node-fetch";
const puppeteer = require("puppeteer");

const LABELS = ["valueEn", "valueVi"];
// Cột mới của users không có trong API cũ (và không nên lộ ra client): bỏ khỏi mọi response
const USER_PRIVATE_FIELDS = ["password", "deletedAt", "tokenVersion", "lastLoginAt", "isActive"];
const VALID_LANGS = ["vi", "en"];

let getPrescriptionPDFBase64 = async (data) => {
  // Tạo HTML template cho đơn thuốc
  let html;
  try {
    html = await ejs.renderFile(
      path.join(__dirname, "../templates/prescription.ejs"),
      data
    );
  } catch (err) {
    process.stdout.write("EJS render error:" + err + "\n");
  }

  // Sử dụng puppeteer để render HTML thành PDF và trả về base64
  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: "networkidle0" });
  const pdfBuffer = await page.pdf({ format: "A4", printBackground: true });
  await browser.close();
  // puppeteer >= 22 trả Uint8Array (toString("base64") của nó KHÔNG mã hoá base64): bọc Buffer cho đúng với mọi phiên bản
  return Buffer.from(pdfBuffer).toString("base64");
};

/** Gửi push tới TẤT CẢ thiết bị của user (bảng device_tokens). Lỗi push không làm hỏng nghiệp vụ. */
const pushToUser = async (userId, title, body, data) => {
  try {
    const tokens = await getTokens(userId);
    await Promise.all(tokens.map((t) => Promise.resolve(sendPushNotification(t, title, body, data)).catch(() => {})));
  } catch (e) {
    logger.error("pushToUser failed:", e && e.message);
  }
};

/** Thời điểm giao dịch -> Date. Nhận ms/giây (số hoặc chuỗi số), "YYYY-MM-DD HH:mm:ss" (giờ VN, PayOS), ISO. */
const parseTxnTime = (v) => {
  if (v === null || v === undefined || v === "") return new Date();
  if (v instanceof Date) return isNaN(v.getTime()) ? new Date() : v;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return new Date(n < 1e11 ? n * 1000 : n);
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return new Date(s.replace(" ", "T") + "+07:00");
  const d = new Date(s);
  return isNaN(d.getTime()) ? new Date() : d;
};

const SENSITIVE_BOOKING_FIELDS = ["confirmTokenHash", "holdExpiresAt"];
/** Booking (plain) -> shape cũ: date ms, bỏ field nhạy cảm/không có ở API cũ. */
const appointmentRow = (plain) => {
  const b = bookingOf(plain);
  SENSITIVE_BOOKING_FIELDS.forEach((k) => delete b[k]);
  delete b.workDate;
  return b;
};

let getTopDoctorHomeServices = async (limitInput, lang) => {
  lang = lang || "vi";
  // Bước 1: chọn id bác sĩ (mới nhất trước) có hồ sơ + bản dịch đúng ngôn ngữ + tên chuyên khoa đúng ngôn ngữ (giống INNER JOIN cũ)
  const idRows = await db.User.findAll({
    where: { roleId: "R2" },
    attributes: ["id"],
    order: [["createdAt", "DESC"], ["id", "DESC"]],
    raw: true,
  });
  const bundle = await loadDoctorBundle(idRows.map((r) => r.id), lang);
  let ids = idRows
    .map((r) => r.id)
    .filter((id) => {
      const e = bundle.get(id);
      return e && e.profile.doctorSpecialty && e.profile.doctorSpecialty.specialtyData && e.profile.doctorSpecialty.specialtyData.length > 0;
    });
  const limit = Number(limitInput);
  if (Number.isFinite(limit) && limit > 0) ids = ids.slice(0, limit);

  let doctors = [];
  if (ids.length) {
    const users = await db.User.findAll({
      where: { id: ids },
      attributes: { exclude: USER_PRIVATE_FIELDS },
      include: [
        { model: db.AllCode, as: "positionData", attributes: LABELS },
        { model: db.AllCode, as: "genderData", attributes: LABELS },
      ],
      raw: false,
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    doctors = ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((u) => {
        const plain = u.get({ plain: true });
        plain.image = imageToString(plain.image);
        const entry = bundle.get(plain.id);
        plain.Doctor_Infor = {
          ...doctorInforShape(entry, lang, { noLookups: true }),
          doctorSpecialty: entry.profile.doctorSpecialty,
        };
        return plain;
      });
  }
  return { errCode: 0, data: doctors };
};

let getAllDoctorServices = async () => {
  let doctors = await db.User.findAll({
    where: { roleId: "R2" },
    attributes: { exclude: USER_PRIVATE_FIELDS },
    include: [
      { model: db.AllCode, as: "positionData", attributes: LABELS },
      { model: db.AllCode, as: "genderData", attributes: LABELS },
    ],
    raw: true,
    nest: true,
  });
  doctors.forEach((item) => {
    item.image = imageToString(item.image);
  });
  return { errCode: 0, data: doctors };
};

// Chấp nhận cả tên cũ (selectedPrice...) lẫn tên thuộc tính mới (priceId...)
const normalizeDoctorInput = (d) => ({
  ...d,
  selectedPrice: d.selectedPrice ?? d.priceId,
  selectedPayment: d.selectedPayment ?? d.paymentId,
  selectedProvince: d.selectedProvince ?? d.provinceId,
});

let checkRequiredFields = (inputData) => {
  let arrFields = [
    "doctorId",
    "contentHTML",
    "contentMarkdown",
    "action",
    "selectedPrice",
    "selectedPayment",
    "selectedProvince",
    "note",
  ];
  let isValid = true;
  let element = "";
  for (let i = 0; i < arrFields.length; i++) {
    if (!inputData[arrFields[i]]) {
      isValid = false;
      element = arrFields[i];
      break;
    }
  }
  return { isValid, element };
};

/**
 * Lưu hồ sơ bác sĩ: DoctorProfile (1 dòng/bác sĩ, thuộc tính dùng chung) + DoctorProfileTranslation (1 dòng/ngôn ngữ).
 * Cả CREATE lẫn UPDATE đều là upsert. specialtyId là NOT NULL ở DB: khi tạo mới bắt buộc có, khi cập nhật bỏ trống thì giữ giá trị cũ.
 * Từ v3 pha 6b chỉ có một bệnh viện nên không còn clinicId; nameClinic/addressClinic chỉ là chữ ghi chú địa điểm khám riêng của bác sĩ (tuỳ chọn).
 */
let saveDetailInforDoctor = async (rawInput) => {
  const inputData = normalizeDoctorInput(rawInput || {});
  const checkObj = checkRequiredFields(inputData);
  if (checkObj.isValid === false) {
    return { errCode: 1, errMessage: `Missing parameter:${checkObj.element}` };
  }
  const lang = inputData.lang || "vi";
  if (!VALID_LANGS.includes(lang)) return { errCode: 1, errMessage: "Invalid parameter:lang" };
  if (String(inputData.note).length > 500) return { errCode: 1, errMessage: "Invalid parameter:note (max 500 chars)" };
  if (String(inputData.nameClinic).length > 255 || String(inputData.addressClinic).length > 255) {
    return { errCode: 1, errMessage: "Invalid parameter:nameClinic/addressClinic (max 255 chars)" };
  }
  const blank = (v) => v === undefined || v === null || v === "";

  try {
    return await db.sequelize.transaction(async (t) => {
      const doctor = await db.User.findOne({ where: { id: inputData.doctorId }, attributes: ["id"], transaction: t, raw: true });
      if (!doctor) return { errCode: 3, errMessage: "Doctor not found" };

      let profile = await db.DoctorProfile.findOne({
        where: { doctorId: inputData.doctorId },
        transaction: t,
        lock: t.LOCK.UPDATE,
        raw: false,
      });

      const specialtyId = !blank(inputData.specialtyId) ? inputData.specialtyId : profile ? profile.specialtyId : null;
      if (blank(specialtyId)) return { errCode: 1, errMessage: "Missing parameter:specialtyId" };

      const profileValues = {
        specialtyId,
        priceId: inputData.selectedPrice,
        provinceId: inputData.selectedProvince,
        paymentId: inputData.selectedPayment,
      };
      if (profile) {
        await profile.update(profileValues, { transaction: t });
      } else {
        await db.DoctorProfile.create({ doctorId: inputData.doctorId, ...profileValues }, { transaction: t });
      }

      const trValues = {
        clinicName: inputData.nameClinic,
        clinicAddress: inputData.addressClinic,
        note: inputData.note,
        contentMarkdown: inputData.contentMarkdown,
        contentHtml: inputData.contentHTML,
      };
      if (inputData.description !== undefined) trValues.description = inputData.description;

      const tr = await db.DoctorProfileTranslation.findOne({
        where: { doctorId: inputData.doctorId, lang },
        transaction: t,
        lock: t.LOCK.UPDATE,
        raw: false,
      });
      if (tr) {
        await tr.update(trValues, { transaction: t });
      } else {
        await db.DoctorProfileTranslation.create({ doctorId: inputData.doctorId, lang, ...trValues }, { transaction: t });
      }
      return { errCode: 0, errMessage: "Save infor doctor succeed!" };
    });
  } catch (e) {
    if (e && (e.name === "SequelizeForeignKeyConstraintError" || e.name === "SequelizeUniqueConstraintError")) {
      return { errCode: 1, errMessage: "Invalid reference (specialty/price/province/payment)" };
    }
    throw e;
  }
};

/** Chi tiết bác sĩ (dùng chung cho detail & profile: hai API cũ trả cùng shape). */
const buildDoctorDetail = async (inputId, lang) => {
  const user = await db.User.findOne({
    where: { id: inputId },
    attributes: { exclude: USER_PRIVATE_FIELDS },
    include: [{ model: db.AllCode, as: "positionData", attributes: LABELS }],
    raw: false,
  });
  if (!user) return {};
  const bundle = await loadDoctorBundle([user.id], lang || undefined);
  const entry = bundle.get(user.id);
  // Code cũ: có lang thì Doctor_Infor là INNER JOIN => không có bản ghi đúng lang thì cả kết quả rỗng
  if (lang && !entry) return {};
  const plain = user.get({ plain: true });
  plain.image = imageToString(plain.image);
  plain.Markdown = entry ? markdownShape(entry.tr) : null;
  plain.Doctor_Infor = entry ? doctorInforShape(entry, lang, { dropIds: true }) : null;
  if (entry && plain.Doctor_Infor) {
    const specList =
      entry.profile.doctorSpecialty && entry.profile.doctorSpecialty.specialtyData;
    const specName = specList && specList[0] ? specList[0].name : null;
    if (specName) {
      plain.Doctor_Infor.specialtyName = specName;
      plain.Doctor_Infor.specialtyData = { name: specName };
    }
    if (entry.profile.specialtyId) {
      const room = await db.Room.findOne({
        where: { specialtyId: entry.profile.specialtyId, isActive: true },
        attributes: ["id", "code", "name", "floor"],
        order: [["id", "ASC"]],
        raw: true,
      });
      plain.assignedRoom = room || null;
    }
  }
  return plain;
};

let getDetailDoctorByIdServices = async (inputId, lang) => {
  if (!inputId) {
    return { errCode: 1, errMessage: " Khong co tham so truyen vao" };
  }
  return { errCode: 0, data: await buildDoctorDetail(inputId, lang) };
};

const sanitizeCapacity = (raw, fallback) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, 20);
};

let bulkCreateScheduleServices = async (data) => {
  if (!data || !Array.isArray(data.arrSchedule) || !data.doctorId || !data.formatedDate) {
    return { errCode: 1, errMessage: "Missing required param !" };
  }
  const defaultMax = getMaxNumberSchedule();
  const baseMax = sanitizeCapacity(data.maxNumber, defaultMax);
  const rows = [];
  const seen = new Set();
  for (const item of data.arrSchedule || []) {
    const workDate = msToDate(item.date ?? data.formatedDate);
    const doctorId = Number(item.doctorId ?? data.doctorId);
    if (!workDate || !item.timeType) {
      return { errCode: 1, errMessage: "Missing required param !" };
    }
    const key = `${doctorId}|${workDate}|${item.timeType}`;
    if (seen.has(key)) continue; // trùng ngay trong yêu cầu
    seen.add(key);
    const maxNumber = sanitizeCapacity(item.maxNumber, baseMax);
    rows.push({ doctorId, workDate, timeType: item.timeType, maxNumber, isClosed: false });
  }

  // Chế độ đồng bộ đầy đủ (sync: true): tạo mới, cập nhật sức chứa/mở lại, xóa ca đã tắt nếu chưa có BN đặt
  if (data.sync === true) {
    const targetDateSet = new Set();
    const rawDates = Array.isArray(data.targetDates) && data.targetDates.length
      ? data.targetDates
      : [data.formatedDate];
    for (const d of rawDates) {
      const wd = msToDate(d);
      if (wd) targetDateSet.add(wd);
    }
    for (const r of rows) targetDateSet.add(r.workDate);

    const targetDates = [...targetDateSet];
    const doctorId = Number(data.doctorId);
    const bookingService = require("./bookingService");
    const lockedSlots = [];

    for (const workDate of targetDates) {
      const [existing, occupied] = await Promise.all([
        db.Schedule.findAll({
          where: { doctorId, workDate },
          raw: true,
        }),
        bookingService.occupancyOfDay(doctorId, workDate),
      ]);

      const desiredForDay = rows.filter((r) => r.workDate === workDate);
      const desiredByTime = new Map(desiredForDay.map((r) => [r.timeType, r]));
      const existingByTime = new Map(existing.map((e) => [e.timeType, e]));

      const toCreate = [];
      for (const [timeType, desired] of desiredByTime.entries()) {
        const cur = existingByTime.get(timeType);
        const taken = occupied.get(timeType) || 0;
        const safeCap = Math.max(desired.maxNumber, taken);
        if (!cur) {
          toCreate.push({ doctorId, workDate, timeType, maxNumber: safeCap, isClosed: false });
        } else if (cur.isClosed || Number(cur.maxNumber) !== safeCap) {
          await db.Schedule.update(
            { isClosed: false, maxNumber: safeCap },
            { where: { id: cur.id } }
          );
        }
      }

      if (toCreate.length) {
        await db.Schedule.bulkCreate(toCreate, { ignoreDuplicates: true });
      }

      // Các ca bị bỏ chọn: chỉ xóa nếu chưa có bệnh nhân đặt; đã có người đặt thì bảo vệ
      for (const cur of existing) {
        if (desiredByTime.has(cur.timeType)) continue;
        const taken = occupied.get(cur.timeType) || 0;
        if (taken > 0) {
          lockedSlots.push({ workDate, timeType: cur.timeType, bookedCount: taken });
        } else {
          await db.Schedule.destroy({ where: { id: cur.id } });
        }
      }
    }

    return { errCode: 0, errMessage: "OK", lockedSlots };
  }

  // Chế độ cũ (tương thích ngược cho caller không gửi sync: true)
  if (rows.length) {
    const dates = [...new Set(rows.map((r) => r.workDate))];
    const existing = await db.Schedule.findAll({
      where: { doctorId: data.doctorId, workDate: dates },
      attributes: ["doctorId", "workDate", "timeType"],
      raw: true,
    });
    const have = new Set(existing.map((e) => `${e.doctorId}|${e.workDate}|${e.timeType}`));
    const toCreate = rows.filter((r) => !have.has(`${r.doctorId}|${r.workDate}|${r.timeType}`));
    if (toCreate.length) {
      // ignoreDuplicates: nếu có yêu cầu song song vừa tạo cùng slot thì bỏ qua thay vì lỗi UNIQUE
      await db.Schedule.bulkCreate(toCreate, { ignoreDuplicates: true });
    }
  }
  return { errCode: 0, errMessage: "OK" };
};

let getScheduleDoctorByDateServices = async ({ doctorId, date }) => {
  if (!doctorId || !date) {
    return { errCode: 1, errMessage: "Không có tham số truyền vào" };
  }
  const workDate = msToDate(date);
  let list = [];
  if (workDate) {
    const rows = await db.Schedule.findAll({
      where: { doctorId, workDate },
      include: [
        { model: db.AllCode, as: "timeTypeData", attributes: LABELS },
        { model: db.User, as: "doctorData", attributes: ["firstName", "lastName"] },
      ],
      order: [["id", "ASC"]],
      raw: false,
    });
    // Số chỗ đã giữ và trạng thái KHÔNG còn lưu ở slot: suy ra từ lịch hẹn đang giữ chỗ (HELD còn hạn / CONFIRMED / FULFILLED), một truy vấn cho cả ngày
    const occupied = await require("./bookingService").occupancyOfDay(doctorId, workDate);
    list = rows.map((r) => {
      const s = scheduleOf(r);
      delete s.workDate;
      delete s.roomId;
      delete s.isClosed;
      const taken = occupied.get(s.timeType) || 0;
      const cap = Number(s.maxNumber) > 0 ? Number(s.maxNumber) : 1;
      s.currentNumber = Math.min(taken, cap);
      s.status = r.isClosed ? "closed" : taken >= cap ? "booked" : "available";
      return s;
    });
  }
  return { errCode: 0, data: list };
};

let getExtraDoctorInforByIdServices = async (inputId, lang) => {
  if (!inputId) {
    return { errCode: 1, errMessage: " Khong co tham so truyen vao" };
  }
  lang = lang || "vi";
  const bundle = await loadDoctorBundle([inputId], lang);
  const entry = bundle.get(Number(inputId));
  const spec = entry && entry.profile.doctorSpecialty && entry.profile.doctorSpecialty.specialtyData;
  // Code cũ: INNER JOIN bản dịch chuyên khoa => thiếu thì trả {}
  if (!entry || !spec || !spec.length) return { errCode: 0, data: {} };
  const info = doctorInforShape(entry, lang, { dropIds: true });
  info.specialty = { name: spec[0].name };
  return { errCode: 0, data: info };
};

let getProfileDoctorByIdServices = async (inputId, lang) => {
  if (!inputId) {
    return { errCode: 1, errMessage: " Khong co tham so truyen vao" };
  }
  return { errCode: 0, data: await buildDoctorDetail(inputId, lang) };
};

let getListPatientForDoctor = async (doctorId, roleId, date, lang) => {
  if (!doctorId || !roleId || !date || !lang) {
    return { errCode: 1, errMessage: "Missing required parameters" };
  }
  const isCashier = roleId === "R4";
  const allDates = date === "ALL" || date === "all";
  const workDate = allDates ? null : msToDate(date);

  let where;
  if (isCashier) {
    // Thu ngân: lịch hẹn đã có hoá đơn (lượt khám đã hoàn thành), cả đã và chưa thanh toán
    where = { id: { [Op.in]: db.sequelize.literal("(SELECT v.appointment_id FROM visits v JOIN invoices i ON i.visit_id = v.id WHERE v.appointment_id IS NOT NULL)") } };
    if (!allDates) where.workDate = workDate;
  } else {
    where = { status: { [Op.in]: [AP.CONFIRMED, AP.FULFILLED] }, doctorId, workDate };
  }
  // Ngày không hợp lệ => không khớp bản ghi nào (như so sánh chuỗi cũ)
  if (!allDates && !workDate) return { errCode: 0, data: [] };

  const patientAttrs = ["firstName", "lastName", "email", "phoneNumber", "address", "gender"];
  const include = [
    {
      model: db.User,
      as: "patientData",
      attributes: isCashier ? ["id", ...patientAttrs] : patientAttrs,
      include: [{ model: db.AllCode, as: "genderData", attributes: LABELS }],
    },
    {
      model: db.Patient,
      as: "patient",
      attributes: ["id", "fullName", "dateOfBirth", "phoneNumber", "gender", "address", "insuranceNumber", "allergies"],
      required: false,
    },
    { model: db.AllCode, as: "timeTypeDataPatient", attributes: LABELS },
  ];

  const rows = await db.Appointment.findAll({
    where,
    include,
    order: [["createdAt", "DESC"], ["id", "DESC"]],
    raw: false,
  });
  const plains = rows.map((r) => r.get({ plain: true }));
  const bundle = await loadDoctorBundle(plains.map((p) => p.doctorId), lang);
  // Lượt khám, hoá đơn (kèm dòng, giao dịch) và bệnh án (cho bác sĩ) của từng lịch hẹn, tải một lần
  const visitByAppointment = new Map();
  const invoiceByAppointment = new Map();
  const encounterByAppointment = new Map();
  if (plains.length) {
    const visits = await db.Visit.findAll({
      where: { bookingId: { [Op.in]: plains.map((p) => p.id) } },
      attributes: ["id", "bookingId", "displayNo", "status", "priority", "triageNote", "checkInAt", "calledAt", "startedAt", "finishedAt"],
      order: [["id", "DESC"]],
      raw: true,
    });
    const byVisit = new Map();
    for (const v of visits) {
      const bId = Number(v.bookingId);
      if (!visitByAppointment.has(bId)) {
        visitByAppointment.set(bId, v);
        byVisit.set(Number(v.id), bId);
      }
    }
    const visitIds = [...byVisit.keys()];
    if (visitIds.length) {
      const [invs, encs] = await Promise.all([
        db.Invoice.findAll({
          where: { visitId: { [Op.in]: visitIds } },
          include: [{ model: db.InvoiceItem, as: "items" }, { model: db.Payment, as: "payments" }],
          raw: false,
        }),
        isCashier
          ? Promise.resolve([])
          : db.Encounter.findAll({
              where: { visitId: { [Op.in]: visitIds } },
              include: [{ model: db.PrescriptionItem, as: "items" }],
              raw: false,
            }),
      ]);
      for (const i of invs) {
        const bId = byVisit.get(Number(i.visitId));
        if (bId) invoiceByAppointment.set(bId, i);
      }
      for (const e of encs) {
        const ep = e.get({ plain: true });
        const bId = byVisit.get(Number(ep.visitId));
        if (bId) {
          const items = (ep.items || [])
            .slice()
            .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0))
            .map((it) => ({
              medicineId: it.medicineId,
              name: it.name,
              quantity: it.quantity,
              unitPrice: Number(it.unitPrice) || 0,
              dosage: it.dosage || "",
              note: it.instruction || "",
            }));
          encounterByAppointment.set(bId, {
            id: ep.id,
            diagnosis: ep.diagnosis || "",
            clinicalExam: ep.clinicalExam || "",
            detailExam: ep.detailExam || "",
            conclusion: ep.conclusion || "",
            advice: ep.advice || "",
            allergy: ep.allergy || "",
            items,
          });
        }
      }
    }
  }

  const data = [];
  for (const p of plains) {
    const entry = bundle.get(p.doctorId);
    // Nhánh bác sĩ: Doctor_Infor là INNER JOIN trong code cũ; nhánh thu ngân: required:false
    if (!entry && !isCashier) continue;
    const b = appointmentRow(p);
    if (b.patientData && p.patient) {
      b.patientData = {
        ...b.patientData,
        dateOfBirth: p.patient.dateOfBirth || null,
      };
    }
    b.patientProfile = p.patient || null;
    const inv = invoiceByAppointment.get(Number(p.id));
    b.invoice = inv ? invoiceView(inv) : null;
    if (!isCashier) {
      const v = visitByAppointment.get(Number(p.id));
      b.visit = v
        ? {
            id: v.id,
            displayNo: v.displayNo,
            status: v.status,
            priority: v.priority,
            triageNote: v.triageNote || null,
            checkInAt: v.checkInAt,
            calledAt: v.calledAt,
            startedAt: v.startedAt,
            finishedAt: v.finishedAt,
          }
        : null;
      b.encounter = encounterByAppointment.get(Number(p.id)) || null;
    }
    if (entry) {
      const info = doctorInforShape(entry, lang, { noLookups: true });
      info.doctorData = { firstName: entry.profile.doctorData && entry.profile.doctorData.firstName, lastName: entry.profile.doctorData && entry.profile.doctorData.lastName };
      info.priceTypeData = entry.profile.priceTypeData;
      if (isCashier) {
        const st = entry.profile.doctorSpecialty && entry.profile.doctorSpecialty.specialtyData && entry.profile.doctorSpecialty.specialtyData[0];
        info.specialty = st
          ? { id: st.id, specialtyId: st.specialtyId, name: st.name, lang: st.lang, createdAt: st.createdAt, updatedAt: st.updatedAt }
          : null;
      }
      b.doctorInforData = info;
    } else {
      b.doctorInforData = null;
    }
    data.push(b);
  }
  return { errCode: 0, data };
};

const buildTimeBooking = ({ timeLabel, workDate }) => {
  if (!timeLabel && !workDate) return "";
  const ms = dateToMs(workDate);
  const date = moment
    .unix(+ms / 1000)
    .locale("vi")
    .format("dddd - DD//MM/YYYY");
  return ` ${timeLabel} ${date}`;
};

const parseBreakdown = (description) => {
  if (!description) return {};
  try {
    return JSON.parse(description) || {};
  } catch (e) {
    return {};
  }
};

/**
 * Hoá đơn của một lịch hẹn, cho màn hình thu ngân. Số tiền là SỐ (không còn chuỗi), trạng thái là của hoá đơn (UNPAID/PAID/VOID),
 * thời điểm là mili giây. Không có giao dịch thì paymentMethod/cashier/paidAt là null.
 */
const invoiceView = (inv) => {
  const pays = (inv.payments || []).map((p) => (typeof p.get === "function" ? p.get({ plain: true }) : p));
  const pay = pays.length ? pays[pays.length - 1] : null;
  const fees = billing.feeSplit(inv.items);
  const ms = (d) => (d ? new Date(d).getTime() : null);
  return {
    id: inv.id, status: inv.status, total: Number(inv.total) || 0,
    examinationFee: fees.examinationFee, medicineFee: fees.medicineFee, medicinesCount: fees.medicinesCount,
    paymentMethod: pay ? pay.method : null, cashier: pay ? pay.cashierName : null, paidAt: pay ? ms(pay.paidAt) : null, note: pay ? pay.note || null : null,
    issuedAt: ms(inv.issuedAt),
  };
};

let sendRemedyService = async (data) => {
  if (!data.doctorId || !data.patientId || !data.timeType) {
    return { errCode: 1, errMessage: "Missing required parameters" };
  }
  const where = {
    doctorId: data.doctorId,
    bookedByUserId: data.patientId,
    timeType: data.timeType,
    status: { [Op.in]: [AP.CONFIRMED, AP.FULFILLED] }, // đã khám xong (FULFILLED) vẫn cho lập/sửa đơn khi hoá đơn chưa thu
  };
  if (data.date) {
    const wd = msToDate(data.date);
    if (wd) where.workDate = wd;
  }
  const appointment = await db.Appointment.findOne({
    where,
    order: [["workDate", "ASC"], ["id", "ASC"]],
    raw: true,
  });
  if (!appointment) {
    return { errCode: 2, errMessage: "Appointment not found or already processed" };
  }

  const [bundle, timeRow] = await Promise.all([
    loadDoctorBundle([appointment.doctorId], "vi"),
    db.AllCode.findOne({ where: { keyMap: appointment.timeType }, raw: true }),
  ]);
  const entry = bundle.get(appointment.doctorId);
  const doctorUser = entry && entry.profile.doctorData;
  const timeString = buildTimeBooking({ timeLabel: timeRow && timeRow.valueVi, workDate: appointment.workDate });
  const doctorName = `${(doctorUser && doctorUser.firstName) || ""} ${(doctorUser && doctorUser.lastName) || ""}`.trim();

  // 1. Tính toán chi phí
  const defaultPrice = entry ? await priceNumber(entry.profile.priceId) : null;
  const examinationFee = Number(data.examinationPrice || defaultPrice || 300000);
  const lines = encounterService.toLines(data.prescription).map((l) => ({ description: l.name, quantity: l.quantity, unitPrice: l.unitPrice }));
  let medicineFee = lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0);
  if (lines.length === 0 && Number(data.medicinePrice) > 0) { // chỉ có tổng tiền thuốc, không có chi tiết
    lines.push({ description: "Thuốc", quantity: 1, unitPrice: Math.round(Number(data.medicinePrice)) });
    medicineFee = lines[0].unitPrice;
  }
  const totalFee = examinationFee + medicineFee;

  // 2. Lập đơn trên LƯỢT KHÁM của lịch hẹn (v3: mọi lần khám là một lượt khám): hoàn thành lượt khám nếu đang khám, rồi đặt tiền khám + dòng thuốc cho hoá đơn.
  const visit = await db.Visit.findOne({ where: { bookingId: appointment.id }, raw: true });
  if (!visit) return { errCode: 3, errMessage: "Bệnh nhân chưa check-in nên chưa có lượt khám để lập đơn thuốc" };
  if (visit.status === "IN_PROGRESS") {
    await queueEngine.finishTicket({ ticketId: visit.id, actor: { id: Number(data.doctorId), permissions: new Set() } });
  } else if (visit.status !== "COMPLETED") {
    return { errCode: 3, errMessage: "Cần bấm 'Bắt đầu khám' ở hàng đợi trước khi lập đơn thuốc" };
  }
  const invoice = await db.sequelize.transaction(async (t) => {
    const inv = await billing.createInvoice({ visitId: visit.id, doctorId: appointment.doctorId }, t);
    if (inv.status !== "UNPAID") return null;
    await billing.setExamFee(inv.id, examinationFee, t);
    await billing.setMedicines(inv.id, lines, t);
    // Bệnh án có cấu trúc lưu ngay (không chờ job PDF/email): chẩn đoán + từng dòng thuốc; job chỉ gắn thêm tài liệu PDF
    const ex = data.examInfo || {};
    await encounterService.saveEncounter({
      visitId: visit.id, doctorId: appointment.doctorId, prescription: data.prescription,
      exam: { diagnosis: ex.diagnosis, clinicalExam: ex.clinicalExam, detailExam: ex.detailExam, conclusion: ex.conclusion, advice: ex.advice, allergy: ex.allergy },
    }, t);
    return inv;
  });
  if (!invoice) return { errCode: 2, errMessage: "Appointment not found or already processed" };

  // Prepare job data for worker to process asynchronously
  const jobData = {
    ...data,
    bookingId: appointment.id,
    amount: totalFee, // Số tiền PayOS thu = Tiền khám + Tiền thuốc
    examinationPrice: examinationFee,
    medicinePrice: medicineFee,
    time: timeString,
    doctorName: doctorName,
    pdfData: {
      time: timeString,
      patientName: data.patientInfo.fullName,
      gender: data.patientInfo.gender,
      birthDate: data.patientInfo.birthDate,
      age: data.patientInfo.age,
      phone: data.patientInfo.phone,
      email: data.patientInfo.email,
      address: data.patientInfo.address,
      city: data.patientInfo.city,
      weight: data.patientInfo.weight,
      height: data.patientInfo.height,
      job: data.patientInfo.occupation,
      note: data.patientInfo.note,
      clinicalExam: data.examInfo.clinicalExam,
      detailExam: data.examInfo.detailExam,
      diagnosis: data.examInfo.diagnosis,
      allergies: data.examInfo.allergy,
      advice: data.examInfo.advice,
      treatment: data.examInfo.conclusion,
      medicines: data.prescription || [],
      examinationFee: `${examinationFee.toLocaleString("vi-VN")} VND`,
      medicineFee: `${medicineFee.toLocaleString("vi-VN")} VND`,
      totalPrice: `${totalFee.toLocaleString("vi-VN")} VND`,
      doctorName: doctorName,
    },
  };

  // Queue the task to run in the background
  await emailServices.sendAttachment(jobData);

  return { errCode: 0, errMessage: "Send remedy queued successfully!" };
};

/** Bước "gửi hoá đơn sang thu ngân" của luồng cũ không còn: hoá đơn có từ lúc hoàn thành lượt khám và thu ngân thấy ngay. Giữ endpoint để giao diện cũ không lỗi. */
let postMedicalAppointmentStatus = async (data) => {
  if (!data.doctorId || !data.patientId || !data.timeType) {
    return { errCode: 1, errMessage: "Missing required parameters" };
  }
  return { errCode: 0, errMessage: "Update medical appointments succeed!" };
};

let sendPayment = async (data, io) => {
  if (!data.email || !data.doctorId || !data.patientId || !data.timeType) {
    return { errCode: 1, errMessage: "Missing required parameters" };
  }
  const where = {
    doctorId: data.doctorId,
    bookedByUserId: data.patientId,
    timeType: data.timeType,
    status: AP.FULFILLED,
  };
  if (data.bookingId && Number.isSafeInteger(Number(data.bookingId))) where.id = Number(data.bookingId);
  else if (data.bookingDate) {
    const wd = msToDate(data.bookingDate);
    if (wd) where.workDate = wd;
  }
  const appointment = await db.Appointment.findOne({ where, order: [["workDate", "ASC"], ["id", "ASC"]], raw: true });

  if (appointment) {
    // Thu đúng tổng hoá đơn (số tiền do client gửi không được tin)
    const inv = await billing.invoiceOfAppointment(appointment.id);
    const r = inv && inv.status === "UNPAID"
      ? await billing.payInvoice({ invoiceId: inv.id, method: data.paymentMethod || "CASH", cashier: { name: data.cashier || "Thu ngân" }, paidAt: parseTxnTime(data.date), note: data.description || "Thanh toán viện phí" })
      : { status: "invalid_state" };
    const paid = r.status === "ok";

    if (paid) {
      // Emit PAYMENT_CONFIRMED to cashier and patient
      if (io) {
        const onlineUsers = getOnlineUsers();
        const notificationData = {
          bookingId: appointment.id,
          patientName: data.patientName,
          amount: data.totalPrice,
          transactionDateTime: data.date,
          doctorId: data.doctorId,
        };

        const cashiers = onlineUsers.filter((user) => user.roleId === "R4");
        const patient = onlineUsers.find((user) => user.id === data.patientId);

        cashiers.forEach((cashier) => {
          io.to(cashier.socketId).emit("PAYMENT_CONFIRMED", { ...notificationData, role: "cashier" });
        });

        if (patient) {
          io.to(patient.socketId).emit("PAYMENT_CONFIRMED", { ...notificationData, role: "patient" });
        }
      }

      await pushToUser(
        data.patientId,
        "Thanh toán thành công",
        `Lịch hẹn khám của bạn (Mã: BOOKING${appointment.id}) đã được thanh toán thành công số tiền ${data.totalPrice} VNĐ.`,
        { bookingId: String(appointment.id), status: "paid" }
      );
    }
  }

  const dataSend = {
    reciverEmail: data.email,
    patientName: data.patientName,
    amount: data.totalPrice,
    time: data.date,
    language: "vi",
  };
  await emailServices.sendEmailPaymentSuccess(dataSend);
  return { errCode: 0, errMessage: "Send remedy succeed!" };
};

// API key Casso đọc từ biến môi trường CASSO_API_KEY (trước đây hard-code trong mã nguồn -> cần rotate key cũ)
const API_KEY = process.env.CASSO_API_KEY;
const API_GET_PAID = "https://oauth.casso.vn/v2/transactions";

let getListGDPR = () => {
  return new Promise(async (resolve, reject) => {
    try {
      const response = await fetch(API_GET_PAID, {
        headers: {
          Authorization: `apikey ${API_KEY}`,
          "Content-Type": "application/json",
        },
      });
      const data = await response.json();
      resolve({
        errCode: 0,
        data: data.data.records,
      });
    } catch (error) {
      logger.error("Error fetching GDPR data:", error);
      resolve({
        errCode: 1,
        errMessage: "Failed to fetch GDPR data",
      });
    }
  });
};

/**
 * Ghi nhận thanh toán online cho booking (PayOS/Casso). IDEMPOTENT:
 *  - cùng gatewayRef (UNIQUE) đã xử lý => 'duplicate', không làm gì thêm;
 *  - booking đã S5 và đã có Payment đã trả => 'duplicate'.
 * Trả { status: 'ok' | 'duplicate' | 'not_found' | 'invalid_state' | 'no_invoice' | 'amount_mismatch' }.
 */
let updateBookingPaymentStatus = async (bookingId, amount, transactionDateTime, io, gatewayRef, { invoiceId } = {}) => {
  const id = Number(bookingId);
  const invId = Number(invoiceId);
  if (!(Number.isSafeInteger(id) && id > 0) && !(Number.isSafeInteger(invId) && invId > 0)) return { status: "not_found" };
  const paidAmount = Number(amount) || 0;
  const ref = gatewayRef ? String(gatewayRef).slice(0, 64) : null;

  let result;
  try {
    result = await db.sequelize.transaction(async (t) => {
      // Xác định hoá đơn: theo mã hoá đơn (INV<id>) hoặc theo lịch hẹn (BOOKING<id>, link cũ)
      let appointment = null;
      let inv;
      if (Number.isSafeInteger(invId) && invId > 0) {
        inv = await db.Invoice.findOne({ where: { id: invId }, raw: false, transaction: t });
        if (!inv) return { status: "not_found" };
        const v = await db.Visit.findOne({ where: { id: inv.visitId }, attributes: ["bookingId"], raw: true, transaction: t });
        if (v && v.bookingId) appointment = await db.Appointment.findOne({ where: { id: v.bookingId }, include: [{ model: db.User, as: "patientData", attributes: ["id", "email", "firstName", "lastName"] }], raw: false, transaction: t });
      } else {
        appointment = await db.Appointment.findOne({
          where: { id }, include: [{ model: db.User, as: "patientData", attributes: ["id", "email", "firstName", "lastName"] }], transaction: t, raw: false,
        });
        if (!appointment) return { status: "not_found" };
        // Lịch chưa khám xong: ai chuyển 1.000đ với nội dung BOOKING<id> cũng không được đánh dấu "đã thanh toán"
        if (appointment.status !== AP.FULFILLED) {
          if (ref && (await db.Payment.count({ where: { gatewayRef: ref }, transaction: t }))) return { status: "duplicate" };
          return { status: "invalid_state", current: appointment.status };
        }
        inv = await billing.invoiceOfAppointment(appointment.id, t);
        if (!inv) return { status: "no_invoice" };
      }
      const r = await billing.payInvoice({
        invoiceId: inv.id, method: "TRANSFER_QR", amount: paidAmount, gatewayRef: ref, paidAt: parseTxnTime(transactionDateTime),
        cashier: { name: "Cổng PayOS / Casso" }, note: `Thanh toán trực tuyến mã ${invId > 0 ? `INV${inv.id}` : `BOOKING${id}`}`,
      }, t);
      if (r.status !== "ok") return r;
      const patient = appointment && appointment.patientData ? appointment.patientData.get({ plain: true }) : null;
      return { status: "ok", doctorId: appointment ? appointment.doctorId : null, patient };
    });
  } catch (e) {
    if (e && e.name === "SequelizeUniqueConstraintError") return { status: "duplicate" };
    throw e;
  }
  if (result.status !== "ok") {
    // Tiền có thể đã vào tài khoản nhưng không ghi nhận được: log để đối soát thủ công
    if (result.status !== "duplicate") logger.warn(`⚠️ [Payment] Không ghi nhận thanh toán ${invId > 0 ? "hoá đơn " + invId : "booking " + id} (${result.status}), số tiền ${paidAmount}, ref ${ref}`);
    return result;
  }

  const patient = result.patient;
  const patientName = patient ? `${patient.firstName || ""} ${patient.lastName || ""}`.trim() : "";
  // Gửi email xác nhận đã thanh toán
  try {
    await emailServices.sendEmailPaymentSuccess({
      reciverEmail: patient && patient.email,
      patientName,
      amount: amount,
      time: transactionDateTime,
      language: "vi",
    });
  } catch (e) {
    logger.error("Gửi email xác nhận thanh toán thất bại:", e);
  }
  // Emit PAYMENT_CONFIRMED to cashier and patient
  try {
    const onlineUsers = getOnlineUsers();
    const notificationData = {
      bookingId: id,
      patientName,
      amount: amount,
      transactionDateTime: transactionDateTime,
      doctorId: result.doctorId,
    };
    const cashiers = onlineUsers.filter((user) => user.roleId === "R4");
    const onlinePatient = onlineUsers.find((user) => user.id === (patient ? patient.id : null));
    if (io) {
      cashiers.forEach((cashier) => {
        io.to(cashier.socketId).emit("PAYMENT_CONFIRMED", { ...notificationData, role: "cashier" });
      });
      if (onlinePatient) {
        io.to(onlinePatient.socketId).emit("PAYMENT_CONFIRMED", { ...notificationData, role: "patient" });
      }
    }
  } catch (e) {
    logger.error("Emit PAYMENT_CONFIRMED thất bại:", e);
  }
  if (patient) {
    await pushToUser(
      patient.id,
      "Thanh toán thành công",
      `Lịch hẹn khám của bạn (Mã: BOOKING${id}) đã được thanh toán thành công số tiền ${amount} VNĐ.`,
      { bookingId: String(id), status: "paid" }
    );
  }
  return result;
};

/** Mã giao dịch phía cổng để chống xử lý trùng: PayOS (reference/paymentLinkId/orderCode) hoặc Casso (id/tid). */
const gatewayRefOf = (p) => {
  if (!p) return null;
  const payosRef = p.reference || p.paymentLinkId || (p.orderCode !== undefined && p.orderCode !== null ? p.orderCode : null);
  if (payosRef) return `PAYOS:${payosRef}`;
  const cassoRef = p.tid || p.id;
  if (cassoRef) return `CASSO:${cassoRef}`;
  return null;
};

const REASON_MESSAGES = {
  not_found: (id) => `Booking ${id} not found`,
  invalid_state: (id) => `Booking ${id} is not in a payable state`,
  amount_mismatch: (id) => `Amount for booking ${id} is lower than the invoice`,
  no_invoice: (id) => `Booking ${id} has no invoice to pay`,
};

// Get all payment and update booking status (Hỗ trợ PayOS và Casso Webhook)
let postConfirmPayment = async (inputData, io) => {
  let paymentData = null;

  // 1. Nếu là webhook từ PayOS có kèm signature
  if (inputData && inputData.signature && payOS) {
    try {
      paymentData = await payOS.webhooks.verify(inputData);
      logger.info("✅ PayOS webhook verified successfully:", paymentData);
    } catch (verifyError) {
      logger.warn("⚠️ PayOS webhook signature verification failed:", verifyError.message);
      paymentData = inputData.data || inputData;
    }
  } else if (inputData && inputData.data) {
    // 2. Format tiêu chuẩn: inputData.data (PayOS hoặc Casso)
    paymentData = inputData.data;
  } else {
    paymentData = inputData;
  }

  // Xử lý khi PayOS kiểm tra kết nối webhook (Test Webhook)
  if (paymentData && (paymentData.description === "test" || paymentData.orderCode === 123 || paymentData.isTest)) {
    return { error: 0, errCode: 0, message: "PayOS test webhook received successfully" };
  }

  if (!paymentData) {
    return { error: 1, errCode: 1, message: "No payment data provided" };
  }

  const description = paymentData.description || "";
  const match = String(description).match(/(BOOKING|INV)[:\s#\-_]*(\d+)/i);

  if (!match) {
    logger.warn("Không tìm thấy mã lịch hẹn/hoá đơn trong description:", description);
    return { error: 0, errCode: 0, message: "Webhook processed (no matching booking pattern)" };
  }

  const isInvoiceCode = match[1].toUpperCase() === "INV";
  const bookingId = isInvoiceCode ? null : match[2];
  const invoiceCodeId = isInvoiceCode ? match[2] : null;
  const amount = paymentData.amount;
  const transactionDateTime = paymentData.transactionDateTime || paymentData.when || new Date().toISOString();

  const res = await updateBookingPaymentStatus(bookingId, amount, transactionDateTime, io, gatewayRefOf(paymentData), { invoiceId: invoiceCodeId });

  if (res.status === "ok" || res.status === "duplicate") {
    return {
      error: 0,
      errCode: 0,
      errMessage: res.status === "ok" ? "Payment confirmed and booking updated successfully" : "Transaction already processed",
      message: "Success",
    };
  }
  return { error: 0, errCode: 2, errMessage: REASON_MESSAGES[res.status](bookingId || `INV${invoiceCodeId}`) };
};

// Create PayOS Payment Link
let createPayOSPaymentLink = (data) => {
  return new Promise(async (resolve, reject) => {
    try {
      if (!payOS) {
        return resolve({
          errCode: -1,
          errMessage: "PayOS chưa được cấu hình Client ID, API Key hoặc Checksum Key trong file .env",
        });
      }

      const idNum = Number(data && data.bookingId);
      if (!Number.isSafeInteger(idNum) || idNum <= 0) {
        return resolve({ errCode: 1, errMessage: "Missing required parameters: bookingId" });
      }

      // Số tiền LẤY TỪ HOÁ ĐƠN trong DB (lập khi hoàn thành lượt khám), không tin giá trị client gửi lên
      const appointment = await db.Appointment.findOne({ where: { id: idNum }, attributes: ["id", "status"], raw: true });
      if (!appointment) return resolve({ errCode: 3, errMessage: "Không tìm thấy lịch hẹn" });
      if (appointment.status !== AP.FULFILLED) return resolve({ errCode: 4, errMessage: "Lịch hẹn chưa khám xong nên chưa thể thanh toán" });
      const invoice = await billing.invoiceOfAppointment(idNum);
      if (invoice && invoice.status === "PAID") return resolve({ errCode: 4, errMessage: "Lịch hẹn này đã được thanh toán" });
      const invoiceAmount = invoice && invoice.status === "UNPAID" ? Number(invoice.total) : 0;
      if (!(invoiceAmount > 0)) return resolve({ errCode: 4, errMessage: "Lịch hẹn chưa có hoá đơn" });

      const amount = invoiceAmount;
      // orderCode phải là số <= 9007199254740991 và duy nhất cho mỗi link.
      // Mã hoá đơn là số nguyên: orderCode = id * 1e6 + 6 chữ số ngẫu nhiên (suy ra được hoá đơn, vẫn không trùng khi tạo lại link).
      const suffix = Math.floor(100000 + Math.random() * 900000);
      const orderCode =
        Number(invoice.id) * 1e6 + suffix <= Number.MAX_SAFE_INTEGER
          ? Number(invoice.id) * 1e6 + suffix
          : Number(String(Date.now()).slice(-6) + Math.floor(1000 + Math.random() * 9000));
      // Nội dung cố định INV<mã hoá đơn> (webhook dựa vào đây để biết hoá đơn; link cũ BOOKING<id> vẫn được nhận), không nhận từ client
      const desc = `INV${invoice.id}`.slice(0, 25);

      // returnUrl/cancelUrl chỉ nhận địa chỉ thuộc frontend của hệ thống (chống chuyển hướng sang trang lạ)
      const front = String(process.env.URL_REACT || "http://localhost:3000").replace(/\/+$/, "");
      const safeUrl = (u, fallback) => (typeof u === "string" && (u === front || u.startsWith(front + "/")) ? u : fallback);
      const returnUrl = safeUrl(data.returnUrl, `${front}/payment-success`);
      const cancelUrl = safeUrl(data.cancelUrl, `${front}/payment-cancel`);

      const paymentBody = {
        orderCode: orderCode,
        amount: amount,
        description: desc,
        cancelUrl: cancelUrl,
        returnUrl: returnUrl,
      };

      const paymentLinkRes = await payOS.paymentRequests.create(paymentBody);

      resolve({
        errCode: 0,
        errMessage: "Create payment link succeed",
        checkoutUrl: paymentLinkRes.checkoutUrl,
        qrCode: paymentLinkRes.qrCode,
        data: paymentLinkRes,
      });
    } catch (e) {
      logger.error("Lỗi tạo link thanh toán PayOS:", e);
      resolve({
        errCode: 1,
        errMessage: e.message || "Tạo link thanh toán thất bại",
      });
    }
  });
};

// Handle PayOS Webhook
let handlePayOSWebhook = async (webhookBody, io) => {
  logger.info("👉 [PayOS Webhook] Nhận dữ liệu webhook:", JSON.stringify(webhookBody, null, 2));

  if (!webhookBody) {
    return { errCode: 1, errMessage: "Missing webhook data" };
  }

  if (!payOS) {
    return { errCode: -1, errMessage: "PayOS is not initialized" };
  }

  // Test webhook của PayOS (kiểm tra kết nối): không có tác dụng phụ nên xử lý trước khi xác thực chữ ký
  const rawData = webhookBody.data || {};
  if (rawData.orderCode === 123 || rawData.description === "test" || webhookBody.description === "test") {
    logger.info("ℹ️ [PayOS Webhook] Xử lý test webhook");
    return { error: 0, errCode: 0, message: "PayOS test webhook received successfully" };
  }

  // BẮT BUỘC xác thực chữ ký. Sai chữ ký => từ chối, KHÔNG dùng dữ liệu chưa xác thực
  // (trước đây vẫn chạy tiếp bằng body gốc nên ai cũng có thể giả webhook để đánh dấu "đã thanh toán").
  let verifiedData = null;
  try {
    verifiedData = await payOS.webhooks.verify(webhookBody);
    logger.info("✅ [PayOS Webhook] Signature verified thành công");
  } catch (verifyError) {
    logger.warn("⛔ [PayOS Webhook] Chữ ký không hợp lệ, từ chối:", verifyError.message);
    return { errCode: 6, errMessage: "Invalid webhook signature" };
  }

  const isSuccess =
    webhookBody.success === true ||
    webhookBody.code === "00" ||
    webhookBody.code === 0 ||
    (verifiedData &&
      (verifiedData.code === "00" ||
        verifiedData.code === 0 ||
        String(verifiedData.desc).toLowerCase() === "success" ||
        String(verifiedData.desc).toLowerCase().includes("thành công")));

  if (!isSuccess) {
    logger.warn("⚠️ [PayOS Webhook] Giao dịch không thành công:", verifiedData);
    return { errCode: 4, errMessage: "Transaction was not successful" };
  }

  const rawDescription =
    (verifiedData && verifiedData.description) ||
    webhookBody.description ||
    (webhookBody.data && webhookBody.data.description) ||
    "";

  logger.info("👉 [PayOS Webhook] Nội dung giao dịch (description):", rawDescription);

  // Hỗ trợ BOOKING123, BOOKING 123, BOOKING: 123, BOOKING#123, BOOKING-123 (booking id là số nguyên)
  // Mã mới INV<mã hoá đơn> (link PayOS tạo từ pha 5a); BOOKING<id> chỉ còn để nhận link cũ đã phát hành.
  const match = String(rawDescription).match(/(BOOKING|INV)[:\s#\-_]*(\d+)/i);
  const isInvoiceCode = !!match && match[1].toUpperCase() === "INV";
  let bookingId = match && !isInvoiceCode ? match[2] : null;
  const invoiceCodeId = match && isInvoiceCode ? match[2] : null;

  if (!bookingId && !invoiceCodeId) {
    logger.warn("⚠️ [PayOS Webhook] Không tìm thấy bookingId trong:", rawDescription);
    return { errCode: 2, errMessage: "No bookingId found in description" };
  }

  logger.info("👉 [PayOS Webhook] Nhận diện:", bookingId ? `booking ${bookingId}` : `hoá đơn ${invoiceCodeId}`);

  const amount = verifiedData.amount || webhookBody.amount || (webhookBody.data && webhookBody.data.amount) || 0;
  const transactionDateTime = verifiedData.transactionDateTime || new Date().toISOString();

  const res = await updateBookingPaymentStatus(bookingId, amount, transactionDateTime, io, gatewayRefOf(verifiedData), { invoiceId: invoiceCodeId });

  if (res.status === "ok" || res.status === "duplicate") {
    logger.info("✅ [PayOS Webhook] Thanh toán TRANSFER_QR cho booking:", bookingId, `(${res.status})`);
    return {
      error: 0,
      errCode: 0,
      errMessage:
        res.status === "ok"
          ? "PayOS payment verified and booking updated successfully"
          : "Transaction already processed",
      message: "Success",
    };
  }
  logger.warn("⚠️ [PayOS Webhook] Không xử lý được booking:", bookingId, res.status);
  if (res.status === "not_found") return { errCode: 3, errMessage: "Booking not found" };
  return { errCode: 5, errMessage: REASON_MESSAGES[res.status](bookingId || `INV${invoiceCodeId}`) };
};

module.exports = {
  getTopDoctorHomeServices: getTopDoctorHomeServices,
  getAllDoctorServices: getAllDoctorServices,
  saveDetailInforDoctor: saveDetailInforDoctor,
  getDetailDoctorByIdServices: getDetailDoctorByIdServices,
  bulkCreateScheduleServices: bulkCreateScheduleServices,
  getScheduleDoctorByDateServices: getScheduleDoctorByDateServices,
  getExtraDoctorInforByIdServices: getExtraDoctorInforByIdServices,
  getProfileDoctorByIdServices: getProfileDoctorByIdServices,
  getListPatientForDoctor: getListPatientForDoctor,
  sendRemedyService: sendRemedyService,
  getListGDPR: getListGDPR,
  postConfirmPayment: postConfirmPayment,
  postMedicalAppointmentStatus: postMedicalAppointmentStatus,
  sendPayment: sendPayment,
  createPayOSPaymentLink: createPayOSPaymentLink,
  handlePayOSWebhook: handlePayOSWebhook,
  getPrescriptionPDFBase64: getPrescriptionPDFBase64,
};
