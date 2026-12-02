/**
 * Thông tin bệnh viện (v3 pha 6b): một dòng hospital_profile + bản dịch theo ngôn ngữ. Thay cho danh sách phòng khám.
 *   getHospital(lang)   -> nội dung giới thiệu + danh sách bác sĩ (trang /hospital của bệnh nhân)
 *   saveHospital(input) -> tạo hoặc cập nhật (upsert) nội dung một ngôn ngữ (màn quản trị)
 */
const db = require("../models");
const { imageOut, upsertTranslation, defined } = require("../utils/contentHelpers");

const LANGS = ["vi", "en"];
const MAX = { name: 255, address: 255, phoneNumber: 32 };

const shape = (hospital, t, doctors) => ({
  image: hospital ? imageOut(hospital.image) : null,
  phoneNumber: hospital ? hospital.phoneNumber ?? null : null,
  lang: t ? t.lang : null,
  name: t ? t.name ?? null : null,
  address: t ? t.address ?? null : null,
  description: t ? t.description ?? null : null,
  contentHTML: t ? t.contentHtml ?? null : null,
  contentMarkdown: t ? t.contentMarkdown ?? null : null,
  doctors,
});

const getHospital = async (lang) => {
  lang = LANGS.includes(lang) ? lang : "vi";
  const hospital = await db.HospitalProfile.findOne({ where: { id: 1 }, attributes: ["id", "image", "phoneNumber"] });
  if (!hospital) return { errCode: 2, errMessage: "Chưa có thông tin bệnh viện" };
  // Bản dịch theo ngôn ngữ yêu cầu; thiếu thì dùng bản tiếng Việt để trang không trống
  const translations = await db.HospitalProfileTranslation.findAll({ where: { hospitalId: 1 } });
  const t = translations.find((x) => x.lang === lang) || translations.find((x) => x.lang === "vi") || translations[0] || null;
  const profiles = await db.DoctorProfile.findAll({ attributes: ["doctorId", "provinceId"], order: [["doctorId", "ASC"]] });
  return { errCode: 0, errMessage: "ok", data: shape(hospital, t, profiles.map((p) => ({ doctorId: p.doctorId, provinceId: p.provinceId }))) };
};

const saveHospital = async (input = {}) => {
  if (!LANGS.includes(input.lang)) return { errCode: 1, errMessage: "Thiếu hoặc sai ngôn ngữ (vi/en)" };
  if (!input.name || !String(input.name).trim()) return { errCode: 1, errMessage: "Thiếu tên bệnh viện" };
  for (const f of Object.keys(MAX)) {
    if (input[f] != null && String(input[f]).length > MAX[f]) return { errCode: 1, errMessage: `${f} quá dài (tối đa ${MAX[f]} ký tự)` };
  }
  const t = await db.sequelize.transaction();
  try {
    let hospital = await db.HospitalProfile.findOne({ where: { id: 1 }, raw: false, transaction: t });
    const base = defined({ image: input.imageBase64 || undefined, phoneNumber: input.phoneNumber });
    if (!hospital) hospital = await db.HospitalProfile.create({ id: 1, isActive: true, ...base }, { transaction: t });
    else if (Object.keys(base).length) await hospital.update(base, { transaction: t });
    await upsertTranslation(
      db.HospitalProfileTranslation, "hospitalId", 1, input.lang,
      defined({ name: String(input.name).trim(), address: input.address, description: input.description, contentHtml: input.contentHTML, contentMarkdown: input.contentMarkdown }),
      t
    );
    await t.commit();
    return { errCode: 0, errMessage: "Đã lưu thông tin bệnh viện" };
  } catch (e) {
    await t.rollback().catch(() => {});
    throw e;
  }
};

module.exports = { getHospital, saveHospital };
