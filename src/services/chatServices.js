const logger = require("../utils/logger");
const db = require("../models");
import { Op } from "sequelize";

// Include thông tin người gửi/nhận từ bảng users (đủ họ tên, SĐT, địa chỉ, vai trò, ảnh)
const USER_ATTRS = [
  "id",
  "firstName",
  "lastName",
  "email",
  "phoneNumber",
  "address",
  "roleId",
  "image",
];
const withUsers = [
  { model: db.User, as: "sender", attributes: USER_ATTRS, paranoid: false, required: false },
  { model: db.User, as: "receiver", attributes: USER_ATTRS, paranoid: false, required: false },
];

const imageOf = (u) =>
  u && u.image ? Buffer.from(u.image, "base64").toString("binary") : null;

const fullNameOf = (u) => {
  if (!u) return null;
  const full = `${u.firstName || ""} ${u.lastName || ""}`.trim();
  return full || u.email || null;
};

const toUserSummary = (u) => ({
  id: u.id,
  firstName: u.firstName || "",
  lastName: u.lastName || "",
  name: fullNameOf(u) || "",
  email: u.email || "",
  phoneNumber: u.phoneNumber || "",
  address: u.address || "",
  roleId: u.roleId || "",
  image: imageOf(u),
});

// Chuẩn hoá về đúng shape: {id,msg,sender:{id,firstName,lastName,name,email,image},receiver:{...},file_*,createdAt,updatedAt}
const toMessage = (m, senderId, receiverId) => ({
  id: m.id,
  msg: m.body,
  sender: {
    id: senderId,
    firstName: m.sender ? m.sender.firstName || "" : "",
    lastName: m.sender ? m.sender.lastName || "" : "",
    name: fullNameOf(m.sender),
    email: m.sender ? m.sender.email : null,
    image: imageOf(m.sender),
  },
  receiver: {
    id: receiverId,
    firstName: m.receiver ? m.receiver.firstName || "" : "",
    lastName: m.receiver ? m.receiver.lastName || "" : "",
    name: fullNameOf(m.receiver),
    email: m.receiver ? m.receiver.email : null,
    image: imageOf(m.receiver),
  },
  file_url: m.fileUrl,
  file_type: m.fileType,
  file_name: m.fileName,
  createdAt: m.createdAt,
  updatedAt: m.updatedAt,
});

let saveMsg = (data) => {
  return new Promise(async (resolve, reject) => {
    try {
      if (!data.sender || !data.receiver) {
        resolve({
          errCode: 1,
          errMessage: "Missing parameter",
        });
      } else {
        let savedMsg = await db.Message.create({
          body: data.msg,
          senderId: data.sender.id,
          receiverId: data.receiver._id || data.receiver.id,
          fileUrl: data.file_url || null,
          fileType: data.file_type || null,
          fileName: data.file_name || null,
        });
        const full = await db.Message.findOne({
          where: { id: savedMsg.id },
          include: withUsers,
          raw: false,
          nest: true,
        });
        const result = toMessage(
          {
            id: savedMsg.id,
            body: savedMsg.body,
            sender: full ? full.sender : null,
            receiver: full ? full.receiver : null,
            fileUrl: savedMsg.fileUrl,
            fileType: savedMsg.fileType,
            fileName: savedMsg.fileName,
            createdAt: savedMsg.createdAt,
            updatedAt: savedMsg.updatedAt,
          },
          savedMsg.senderId,
          savedMsg.receiverId
        );

        resolve({
          errCode: 0,
          errMesssage: "Save Message Succesfull",
          data: result,
        });
      }
    } catch (e) {
      reject(e);
    }
  });
};

let getMsg = (id, userId, offset) => {
  return new Promise(async (resolve, reject) => {
    try {
      if (!id || !userId) {
        return resolve({
          errCode: 1,
          errMessage: "Missing parameter",
          data: [],
        });
      }

      let allMsg = await db.Message.findAll({
        where: {
          [Op.or]: [
            { senderId: id, receiverId: userId },
            { senderId: userId, receiverId: id },
          ],
        },
        include: withUsers,
        order: [
          ["createdAt", "DESC"],
          ["id", "DESC"],
        ],
        limit: 25,
        offset: offset || 0,
        raw: false,
        nest: true,
      });

      let result = (allMsg || [])
        .reverse()
        .map((m) => toMessage(m, m.senderId, m.receiverId));

      resolve({
        errCode: 0,
        errMessage: "Fetched messages successfully",
        data: result,
      });
    } catch (e) {
      logger.error("Error in getMsg:", e);
      reject({
        errCode: -1,
        errMessage: "Internal server error",
        data: [],
      });
    }
  });
};

/**
 * Danh sách hội thoại gần đây & liên hệ hợp lệ theo vai trò (chuẩn RBAC, không cần quyền user:read:any của Admin).
 * - conversations: tất cả người đã từng trao đổi tin nhắn, sắp theo tin mới nhất.
 * - contacts: với Bác sĩ (R2) là các bệnh nhân đã đặt lịch với bác sĩ đó; Admin (R1) là người dùng gần đây; Thu ngân (R4) là bệnh nhân có lịch hẹn.
 */
let getChatContacts = async (userId, roleId) => {
  if (!userId) {
    return { errCode: 1, errMessage: "Missing userId", data: { conversations: [], contacts: [] } };
  }
  const meId = Number(userId);

  // 1. Lấy các tin nhắn gần đây liên quan tới user hiện tại
  const recentMsgs = await db.Message.findAll({
    where: {
      [Op.or]: [{ senderId: meId }, { receiverId: meId }],
    },
    attributes: ["id", "senderId", "receiverId", "body", "fileName", "fileType", "createdAt"],
    order: [
      ["createdAt", "DESC"],
      ["id", "DESC"],
    ],
    limit: 500,
    raw: true,
  });

  const convOrder = [];
  const lastByPeer = new Map();
  for (const m of recentMsgs) {
    const peerId = Number(m.senderId) === meId ? Number(m.receiverId) : Number(m.senderId);
    if (!peerId || peerId === meId) continue;
    if (!lastByPeer.has(peerId)) {
      convOrder.push(peerId);
      lastByPeer.set(peerId, {
        lastMessage: m.body || "",
        lastFileName: m.fileName || null,
        lastFileType: m.fileType || null,
        lastMessageAt: m.createdAt,
        isLastMine: Number(m.senderId) === meId,
      });
    }
  }

  // 2. Lấy danh sách liên hệ phù hợp vai trò
  let contactIds = [];
  if (roleId === "R2") {
    const appts = await db.Appointment.findAll({
      where: { doctorId: meId },
      attributes: ["bookedByUserId"],
      order: [["id", "DESC"]],
      limit: 200,
      raw: true,
    });
    const seen = new Set();
    for (const a of appts) {
      const pid = Number(a.bookedByUserId);
      if (pid && pid !== meId && !seen.has(pid)) {
        seen.add(pid);
        contactIds.push(pid);
      }
    }
  } else if (roleId === "R3") {
    // Bệnh nhân: danh sách tất cả bác sĩ đang hoạt động để chủ động nhắn tư vấn
    const doctors = await db.User.findAll({
      where: { roleId: "R2", id: { [Op.ne]: meId } },
      attributes: ["id"],
      order: [["id", "ASC"]],
      limit: 100,
      raw: true,
    });
    contactIds = doctors.map((d) => Number(d.id));
  } else if (roleId === "R1") {
    const users = await db.User.findAll({
      where: {
        id: { [Op.ne]: meId },
        roleId: { [Op.ne]: "R8" },
      },
      attributes: ["id"],
      order: [["id", "DESC"]],
      limit: 100,
      raw: true,
    });
    contactIds = users.map((u) => Number(u.id));
  } else if (roleId === "R4") {
    const appts = await db.Appointment.findAll({
      attributes: ["bookedByUserId"],
      order: [["id", "DESC"]],
      limit: 200,
      raw: true,
    });
    const seen = new Set();
    for (const a of appts) {
      const pid = Number(a.bookedByUserId);
      if (pid && pid !== meId && !seen.has(pid)) {
        seen.add(pid);
        contactIds.push(pid);
      }
    }
  } else {
    contactIds = [...convOrder];
  }

  // 3. Tải hồ sơ user (kèm chức danh positionData nếu là bác sĩ) trong 1 truy vấn
  const allIds = [...new Set([...convOrder, ...contactIds])];
  const userMap = new Map();
  if (allIds.length > 0) {
    const rows = await db.User.findAll({
      where: { id: { [Op.in]: allIds } },
      attributes: USER_ATTRS,
      include: [
        { model: db.AllCode, as: "positionData", attributes: ["valueVi", "valueEn"], required: false },
      ],
      raw: false,
    });
    for (const row of rows) {
      const u = row.get({ plain: true });
      userMap.set(Number(u.id), {
        ...toUserSummary(u),
        positionData: u.positionData || null,
      });
    }
  }

  const conversations = convOrder
    .map((pid) => {
      const u = userMap.get(pid);
      if (!u) return null;
      return {
        ...u,
        ...lastByPeer.get(pid),
      };
    })
    .filter(Boolean);

  const contacts = contactIds
    .map((pid) => {
      const u = userMap.get(pid);
      if (!u) return null;
      const last = lastByPeer.get(pid);
      return last ? { ...u, ...last } : u;
    })
    .filter(Boolean);

  return {
    errCode: 0,
    data: { conversations, contacts },
  };
};

let delMsg = ({ msgId, userId }) => {
  return new Promise(async (resolve, reject) => {
    try {
      if (!msgId) {
        resolve({
          errCode: 1,
          errMessage: "Missing parameter",
        });
      } else {
        let msg = await db.Message.findOne({
          where: { id: msgId },
          raw: false,
        });

        if (!msg) {
          resolve({
            errCode: 2,
            errMessage: "Message not found",
          });
        } else {
          if (msg.senderId != userId) {
            return resolve({
              errCode: 3,
              errMessage: "Unauthorized to delete this message",
            });
          }
          await msg.destroy();

          resolve({
            errMessage: "delMsg",
            errCode: 0,
          });
        }
      }
    } catch (e) {
      reject(e);
    }
  });
};

module.exports = {
  saveMsg: saveMsg,
  getMsg: getMsg,
  getChatContacts: getChatContacts,
  delMsg: delMsg,
};
