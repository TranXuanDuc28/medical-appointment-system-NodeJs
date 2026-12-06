const logger = require("./logger");
import { Queue, Worker } from "bullmq";
import emailServices from "../services/emailServices";

let emailQueue = null;
let emailWorker = null;
let queueConnectionOptions = null;

// Helper to prepare PDF, generate PayOS link, and save medical record in background
const prepareRemedyDataAndSaveHistory = async (data) => {
  const doctorServices = require("../services/doctorServices");
  const db = require("../models/index");

  // 1. Generate PDF
  logger.info(`[Queue] Generating PDF for booking ${data.bookingId}...`);
  let pdfBase64 = "";
  try {
    pdfBase64 = await doctorServices.getPrescriptionPDFBase64(data.pdfData);
    data.imgBase64 = `data:application/pdf;base64,${pdfBase64}`;
  } catch (pdfErr) {
    logger.error("[Queue] Error generating PDF prescription:", pdfErr);
  }

  // 2. Create PayOS Payment Link
  logger.info(`[Queue] Creating PayOS payment link for booking ${data.bookingId}...`);
  try {
    const payosRes = await doctorServices.createPayOSPaymentLink({
      bookingId: data.bookingId,
      amount: data.amount,
    });
    if (payosRes && payosRes.errCode === 0) {
      data.payosUrl = payosRes.checkoutUrl;
    }
  } catch (payosErr) {
    logger.error("[Queue] Error creating PayOS link:", payosErr);
  }

  // 3. Lưu bệnh án có cấu trúc (encounters + prescription_items, thay MedicalRecord/JSON): 1 bệnh án / lượt khám (UNIQUE visit_id) => upsert, retry job không tạo trùng
  logger.info(`[Queue] Saving encounter for booking ${data.bookingId}...`);
  try {
    const encounterService = require("../services/encounterService");
    const visit = data.bookingId ? await db.Visit.findOne({ where: { bookingId: data.bookingId }, attributes: ["id"], raw: true }) : null;
    if (!visit) {
      logger.error(`[Queue] Không có lượt khám cho booking ${data.bookingId}: không lưu được bệnh án`);
    } else {
      // Không ghi đè PDF đã có bằng chuỗi rỗng khi lần này tạo PDF lỗi (document rỗng = giữ nguyên)
      await encounterService.saveEncounter({
        visitId: visit.id, doctorId: data.doctorId, document: pdfBase64 || undefined,
        exam: { diagnosis: data.examInfo.diagnosis, clinicalExam: data.examInfo.clinicalExam, detailExam: data.examInfo.detailExam, conclusion: data.examInfo.conclusion, advice: data.examInfo.advice, allergy: data.examInfo.allergy },
        prescription: data.prescription,
      });
    }
  } catch (dbErr) {
    logger.error("[Queue] Error saving encounter to database:", dbErr);
  }
};

// Thư mục chứa các hàm gửi mail gốc để chạy trực tiếp (khi Redis offline)
const executeEmailDirectly = async (taskType, data) => {
  logger.info(`[Queue Fallback] Processing task ${taskType} directly`);
  try {
    if (taskType === "sendSimpleEmail") {
      await emailServices.sendSimpleEmailDirect(data);
    } else if (taskType === "sendAttachment") {
      await prepareRemedyDataAndSaveHistory(data);
      await emailServices.sendAttachmentDirect(data);
    } else if (taskType === "sendEmailPaymentSuccess") {
      await emailServices.sendEmailPaymentSuccessDirect(data);
    } else if (taskType === "sendRescheduleEmail") {
      await emailServices.sendRescheduleEmailDirect(data);
    } else if (taskType === "sendPasswordResetEmail") {
      await emailServices.sendPasswordResetEmailDirect(data);
    }
  } catch (error) {
    logger.error(`[Queue Fallback] Failed to execute email task directly for ${taskType}:`, error);
  }
};

export const initQueue = () => {
  const host = process.env.REDIS_HOST || "127.0.0.1";
  const port = parseInt(process.env.REDIS_PORT || "6379");
  queueConnectionOptions = { host, port };

  try {
    // BullMQ khởi tạo Queue
    emailQueue = new Queue("emailQueue", {
      connection: queueConnectionOptions,
    });

    // BullMQ khởi tạo Worker xử lý các jobs
    emailWorker = new Worker(
      "emailQueue",
      async (job) => {
        const { taskType, data } = job.data;
        logger.info(`[Queue Worker] Executing job ${job.id} for task ${taskType}`);

        if (taskType === "sendSimpleEmail") {
          await emailServices.sendSimpleEmailDirect(data);
        } else if (taskType === "sendAttachment") {
          await prepareRemedyDataAndSaveHistory(data);
          await emailServices.sendAttachmentDirect(data);
        } else if (taskType === "sendEmailPaymentSuccess") {
          await emailServices.sendEmailPaymentSuccessDirect(data);
        } else if (taskType === "sendRescheduleEmail") {
          await emailServices.sendRescheduleEmailDirect(data);
        } else if (taskType === "sendPasswordResetEmail") {
          await emailServices.sendPasswordResetEmailDirect(data);
        }
      },
      {
        connection: queueConnectionOptions,
        concurrency: 2, // Xử lý tối đa 2 job đồng thời
      }
    );

    emailQueue.on("error", (err) => {
      logger.warn("⚠️ BullMQ Queue connection warning:", err.message);
    });

    emailWorker.on("error", (err) => {
      logger.warn("⚠️ BullMQ Worker connection warning:", err.message);
    });

    emailWorker.on("completed", (job) => {
      logger.info(`[Queue Worker] Job ${job.id} completed successfully.`);
    });

    emailWorker.on("failed", (job, err) => {
      logger.error(`[Queue Worker] Job ${job.id} failed with error:`, err.message);
    });

    logger.info("✅ BullMQ Task Queue & Worker initialized successfully!");
  } catch (error) {
    logger.warn("⚠️ Could not initialize BullMQ. Using direct synchronous execution instead.", error.message);
    emailQueue = null;
    emailWorker = null;
  }
};

export const addEmailJob = async (taskType, data) => {
  if (emailQueue) {
    try {
      await emailQueue.add(
        taskType,
        { taskType, data },
        {
          attempts: 3, // Retry tối đa 3 lần nếu lỗi
          backoff: {
            type: "exponential",
            delay: 5000, // Đợi 5s trước khi retry
          },
        }
      );
      logger.info(`[Queue] Successfully queued job: ${taskType}`);
      return;
    } catch (err) {
      logger.warn(`[Queue] Failed to add job to BullMQ, falling back to direct execution: ${err.message}`);
    }
  }

  // Chạy đồng bộ trực tiếp nếu Redis/Queue không hoạt động
  setImmediate(() => executeEmailDirectly(taskType, data));
};
