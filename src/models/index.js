"use strict";
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const Sequelize = require("sequelize");
const basename = path.basename(__filename);
const db = {};

const sequelize = new Sequelize(
  process.env.DB_DATABASE_NAME,
  process.env.DB_USERNAME,
  process.env.DB_PASSWORD,
  {
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    dialect: process.env.DB_DIALECT,
    logging: false,
    // mysql2 >= 3.2x từ chối lấy khóa công khai qua kết nối không TLS (caching_sha2_password). Chỉ bật khi DB nằm trong
    // mạng riêng (Docker Compose): DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true. Mặc định TẮT.
    dialectOptions:
      process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === "true" ? { allowPublicKeyRetrieval: true } : {},
    query: { raw: true },
    timezone: "+07:00",
    // Mặc định Sequelize chỉ 5 kết nối: quá ít cho giờ cao điểm (mỗi thao tác hàng đợi giữ 1 kết nối suốt transaction)
    pool: {
      max: Number(process.env.DB_POOL_MAX) || 20,
      min: 0,
      acquire: Number(process.env.DB_POOL_ACQUIRE_MS) || 30000,
      idle: 10000,
    },
    define: {
      // Schema v2: cột snake_case (created_at, doctor_id...), thuộc tính trong code giữ camelCase
      underscored: true,
      freezeTableName: true,
    },
  }
);

fs.readdirSync(__dirname)
  .filter((file) => file.indexOf(".") !== 0 && file !== basename && file.slice(-3) === ".js")
  .forEach((file) => {
    const model = require(path.join(__dirname, file))(sequelize, Sequelize.DataTypes);
    db[model.name] = model;
  });

Object.keys(db).forEach((modelName) => {
  if (db[modelName].associate) db[modelName].associate(db);
});

db.sequelize = sequelize;
db.Sequelize = Sequelize;
module.exports = db;
