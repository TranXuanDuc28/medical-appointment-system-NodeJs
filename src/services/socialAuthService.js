// Đăng nhập bằng Google / Facebook: server TỰ xác thực token với nhà cung cấp (không tin dữ liệu do trình duyệt gửi).
// Chỉ dành cho tài khoản bệnh nhân (R3). Tài khoản nhân viên phải đăng nhập bằng mật khẩu.
const logger = require("../utils/logger");
import db from "../models/index";

const GRAPH = "https://graph.facebook.com/v19.0";

class SocialAuthError extends Error {
  constructor(errCode, message) {
    super(message);
    this.errCode = errCode;
  }
}

const getJson = async (url, headers) => {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new SocialAuthError(11, "Token không hợp lệ hoặc đã hết hạn");
  return body;
};

const splitName = (full, first, last) => {
  if (first || last) return { firstName: first || "", lastName: last || "" };
  const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { firstName: parts[0] || "", lastName: "" };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
};

// accessToken lấy từ Google Identity Services (OAuth implicit flow ở trình duyệt)
const verifyGoogle = async (accessToken) => {
  const clientId = process.env.GOOGLE_CLIENT_ID || process.env.REACT_APP_GOOGLE_CLIENT_ID;
  if (!clientId) throw new SocialAuthError(10, "Đăng nhập Google chưa được cấu hình (GOOGLE_CLIENT_ID)");
  const info = await getJson(
    `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
  );
  // Token phải được cấp cho CHÍNH ứng dụng này, nếu không ai cũng có thể mang token của app khác đến
  if (info.aud !== clientId && info.azp !== clientId) {
    throw new SocialAuthError(11, "Token Google không dành cho ứng dụng này");
  }
  const p = await getJson("https://www.googleapis.com/oauth2/v3/userinfo", {
    Authorization: `Bearer ${accessToken}`,
  });
  if (!p.email || p.email_verified !== true) {
    throw new SocialAuthError(12, "Email Google chưa được xác minh");
  }
  return { email: p.email.toLowerCase(), ...splitName(p.name, p.given_name, p.family_name) };
};

const verifyFacebook = async (accessToken) => {
  const appId = process.env.FACEBOOK_APP_ID || process.env.REACT_APP_FACEBOOK_APP_ID;
  const secret = process.env.FACEBOOK_APP_SECRET;
  if (!appId || !secret) {
    throw new SocialAuthError(10, "Đăng nhập Facebook chưa được cấu hình (FACEBOOK_APP_ID, FACEBOOK_APP_SECRET)");
  }
  const dbg = await getJson(
    `${GRAPH}/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(appId + "|" + secret)}`
  );
  if (!dbg.data || dbg.data.is_valid !== true || String(dbg.data.app_id) !== String(appId)) {
    throw new SocialAuthError(11, "Token Facebook không hợp lệ");
  }
  const p = await getJson(
    `${GRAPH}/me?fields=id,name,first_name,last_name,email&access_token=${encodeURIComponent(accessToken)}`
  );
  if (!p.id) throw new SocialAuthError(11, "Không lấy được thông tin Facebook");
  // Facebook có thể không trả email (tài khoản đăng ký bằng SĐT): dùng địa chỉ định danh nội bộ
  const email = (p.email || `fb_${p.id}@facebook.invalid`).toLowerCase();
  return { email, ...splitName(p.name, p.first_name, p.last_name) };
};

const USER_ATTRS = ["id", "email", "roleId", "firstName", "lastName", "image", "isActive", "tokenVersion"];
const USER_INCLUDE = [
  { model: db.AllCode, as: "roleData", attributes: ["valueEn", "valueVi"] },
  { model: db.AllCode, as: "positionData", attributes: ["valueEn", "valueVi"] },
];

// Trả về cùng dạng với handleUserLogin: { errCode, errMessage, users }
const socialLogin = async (provider, accessToken) => {
  try {
    const profile = provider === "google" ? await verifyGoogle(accessToken) : await verifyFacebook(accessToken);

    let user = await db.User.findOne({ where: { email: profile.email }, paranoid: false });
    if (user && user.deletedAt) return { errCode: 5, errMessage: "Tài khoản đã bị xoá, vui lòng liên hệ quản trị viên!" };
    if (!user) {
      user = await db.User.create({
        email: profile.email,
        firstName: profile.firstName,
        lastName: profile.lastName,
        roleId: "R3",
        isActive: true,
        tokenVersion: 0,
      });
    } else if (user.roleId !== "R3") {
      return { errCode: 6, errMessage: "Tài khoản nhân viên vui lòng đăng nhập bằng tên đăng nhập và mật khẩu." };
    } else if (user.isActive === false) {
      return { errCode: 5, errMessage: "Tài khoản đã bị khoá, vui lòng liên hệ quản trị viên!" };
    }

    const full = await db.User.findOne({ attributes: USER_ATTRS, where: { id: user.id }, include: USER_INCLUDE, raw: false, nest: true });
    const plain = full.get({ plain: true });
    if (plain.image) plain.image = Buffer.from(plain.image, "base64").toString("binary");
    db.User.update({ lastLoginAt: new Date() }, { where: { id: plain.id } }).catch(() => {});
    return { errCode: 0, errMessage: "Ok!", users: plain };
  } catch (e) {
    if (e instanceof SocialAuthError) return { errCode: e.errCode, errMessage: e.message };
    logger.error(`socialLogin(${provider}) lỗi: ${e && e.message}`);
    return { errCode: -1, errMessage: "Không thể xác thực với nhà cung cấp, vui lòng thử lại" };
  }
};

module.exports = { socialLogin };
