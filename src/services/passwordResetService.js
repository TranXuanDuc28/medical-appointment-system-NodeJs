/**
 * Quên mật khẩu (token dùng một lần, lưu băm SHA-256, hết hạn 30 phút).
 * - request: LUÔN trả kết quả giống nhau dù email có tồn tại hay không (chống dò tài khoản).
 * - reset: đổi mật khẩu, tăng tokenVersion (vô hiệu access token cũ) và thu hồi mọi refresh token.
 */
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { Op } = require("sequelize");
const logger = require("../utils/logger");
const db = require("../models/index");

const TTL_MIN = 30;
const COOLDOWN_SEC = 60; // mỗi tài khoản tối đa 1 email / phút
const MIN_PASSWORD = 6;

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const PR = () => db.sequelize.models.PasswordReset;
const err = (status, message) => Object.assign(new Error(message), { status, code: "BAD_REQUEST" });

const isValidEmail = (e) => typeof e === "string" && e.length <= 255 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const validatePassword = (p) => {
  if (typeof p !== "string" || p.length < MIN_PASSWORD) throw err(400, `Mật khẩu tối thiểu ${MIN_PASSWORD} ký tự`);
  if (p.length > 72) throw err(400, "Mật khẩu tối đa 72 ký tự");
};

// Gửi mail qua hàng đợi (nạp lười vì emailServices là ESM); test thay hàm này để khỏi gửi thật
const deps = { sendMail: (d) => require("./emailServices").sendPasswordResetEmail(d) };

const buildLink = (token) => `${process.env.URL_REACT}/reset-password?token=${token}`;

const request = async (email, { ip, language } = {}) => {
  if (!isValidEmail(email)) throw err(400, "Email không hợp lệ");
  const user = await db.User.findOne({ where: { email: email.trim() } });
  if (!user || user.isActive === false) return { sent: false }; // im lặng

  const recent = await PR().findOne({
    where: { userId: user.id, createdAt: { [Op.gt]: new Date(Date.now() - COOLDOWN_SEC * 1000) } },
  });
  if (recent) return { sent: false };

  // Token cũ chưa dùng bị vô hiệu: mỗi tài khoản chỉ có một liên kết còn hiệu lực
  await PR().update({ usedAt: new Date() }, { where: { userId: user.id, usedAt: null } });
  const token = crypto.randomBytes(32).toString("hex");
  await PR().create({
    userId: user.id,
    tokenHash: sha256(token),
    expiresAt: new Date(Date.now() + TTL_MIN * 60 * 1000),
    ip: ip || null,
  });

  try {
    await deps.sendMail({
      reciverEmail: user.email,
      name: [user.lastName, user.firstName].filter(Boolean).join(" ") || user.email,
      link: buildLink(token),
      minutes: TTL_MIN,
      language: language === "en" ? "en" : "vi",
    });
  } catch (e) {
    logger.error("[PasswordReset] gửi email lỗi:", e);
  }
  return { sent: true, token }; // token chỉ để test; controller không trả ra client
};

const findValid = async (token, transaction) => {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  return PR().findOne({
    where: { tokenHash: sha256(token), usedAt: null, expiresAt: { [Op.gt]: new Date() } },
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });
};

const checkToken = async (token) => ({ valid: !!(await findValid(token)) });

const reset = async (token, newPassword) => {
  validatePassword(newPassword);
  const hash = bcrypt.hashSync(newPassword, 10);
  await db.sequelize.transaction(async (t) => {
    const row = await findValid(token, t);
    if (!row) throw err(400, "Liên kết không hợp lệ hoặc đã hết hạn");
    const user = await db.User.findByPk(row.userId, { transaction: t });
    if (!user) throw err(400, "Liên kết không hợp lệ hoặc đã hết hạn");
    await db.User.update(
      { password: hash, tokenVersion: Number(user.tokenVersion || 0) + 1 },
      { where: { id: user.id }, transaction: t }
    );
    const now = new Date();
        await PR().update({ usedAt: now }, { where: { userId: user.id, usedAt: null }, transaction: t });
    await db.sequelize.models.RefreshToken.update(
      { revokedAt: now },
      { where: { userId: user.id, revokedAt: null }, transaction: t }
    );
  });
  return { ok: true };
};

module.exports = { deps, request, checkToken, reset, isValidEmail, validatePassword, TTL_MIN };
