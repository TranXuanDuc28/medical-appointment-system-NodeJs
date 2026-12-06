/**
 * Smoke test xuất PDF đơn thuốc (puppeteer + ejs) và nạp nodemailer.
 *   node scripts/smoke-pdf.js
 * Chạy sau mỗi lần nâng puppeteer/nodemailer: các bản mới từng đổi kiểu dữ liệu trả về của page.pdf() (Buffer -> Uint8Array).
 * Cần Chromium do puppeteer tải về. Không gửi email, không đụng DB.
 */
require("dotenv").config({ quiet: true });
const path = require("path");
require("@babel/register")({
  cwd: path.join(__dirname, ".."),
  only: [(p) => p.startsWith(path.join(__dirname, "..", "src"))],
  presets: ["@babel/preset-env"],
});
const svc = require("../src/services/doctorServices");

const data = {
  address: "1 Nguyễn Văn Linh", advice: "Uống nhiều nước", age: 40, allergies: "Không", birthDate: "01/01/1986", city: "Đà Nẵng",
  clinicalExam: "Ổn", detailExam: "-", diagnosis: "Cảm cúm", doctorName: "BS Nguyễn Văn A", email: "a@example.com", examinationFee: "150000",
  gender: "Nam", height: "170", job: "KS", patientName: "Trần B", phone: "0900000000", weight: "65", time: "06/12/2026", note: "-", treatment: "Nghỉ ngơi",
  medicines: [{ name: "Paracetamol", quantity: 10, dosage: "2 viên/ngày", note: "Sau ăn", price: 2000, total: 20000, unit: "viên" }],
  medicineFee: 20000, totalPrice: 170000,
};

(async () => {
  const buf = Buffer.from(await svc.getPrescriptionPDFBase64(data), "base64");
  const okPdf = buf.slice(0, 5).toString() === "%PDF-" && buf.length > 5000;
  const nm = require("nodemailer");
  const okMail = typeof nm.createTransport({ host: "localhost", port: 25 }).sendMail === "function";
  console.log(`${okPdf ? "✅" : "❌"} PDF đơn thuốc: ${buf.length} byte, đầu tệp "${buf.slice(0, 5).toString()}"`);
  console.log(`${okMail ? "✅" : "❌"} nodemailer ${require("nodemailer/package.json").version}`);
  process.exit(okPdf && okMail ? 0 : 1);
})().catch((e) => { console.error("❌", e.message); process.exit(1); });
