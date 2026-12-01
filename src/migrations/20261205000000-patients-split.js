"use strict";

/**
 * V3 – PHA 1: tách NGƯỜI ĐƯỢC KHÁM (patients) khỏi TÀI KHOẢN quản lý hồ sơ (account_patients).
 *
 * Trước: patient_profiles vừa là người bệnh vừa là liên kết "tài khoản nào quản lý" (owner_user_id + relationship);
 *        bệnh nhân vãng lai KHÔNG có hồ sơ (chỉ walk_in_name/phone trên vé) nên không có lịch sử khám.
 * Sau:   patients (người, không bắt buộc có tài khoản) + account_patients (liên kết). Mỗi vé vãng lai có một patients.
 *
 * Giữ NGUYÊN id: patients.id = patient_profiles.id cũ, nên các cột patient_profile_id ở bookings / medical_records /
 * queue_tickets chỉ cần đổi khoá ngoại sang bảng mới (không phải đổi dữ liệu). Các cột sẽ được đổi tên ở pha 3–4.
 * Vãng lai: gom theo (họ tên, SĐT) – cùng một người khám nhiều lần dùng chung một patients.
 * Hoàn tác được (down) – vãng lai không có tài khoản sẽ mất liên kết ở vé (patient_profile_id = NULL) vì schema cũ không chứa được họ.
 */
const PATIENTS = `CREATE TABLE patients (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  full_name VARCHAR(200) NOT NULL,
  date_of_birth DATE NULL,
  gender_code VARCHAR(32) NULL,
  phone_number VARCHAR(32) NULL,
  address VARCHAR(255) NULL,
  insurance_number VARCHAR(32) NULL,
  blood_type ENUM('A+','A-','B+','B-','AB+','AB-','O+','O-') NULL,
  allergies TEXT NULL,
  chronic_conditions TEXT NULL,
  deleted_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_patients_phone (phone_number),
  KEY idx_patients_name (full_name),
  CONSTRAINT fk_patients_gender FOREIGN KEY (gender_code) REFERENCES reference_codes (code) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const ACCOUNT_PATIENTS = `CREATE TABLE account_patients (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL COMMENT 'Tài khoản quản lý hồ sơ',
  patient_id BIGINT UNSIGNED NOT NULL,
  relationship ENUM('SELF','CHILD','PARENT','SPOUSE','OTHER') NOT NULL DEFAULT 'SELF',
  self_flag TINYINT GENERATED ALWAYS AS (IF(relationship = 'SELF', 1, NULL)) STORED,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_account_patient (user_id, patient_id),
  UNIQUE KEY uq_account_one_self (user_id, self_flag) COMMENT 'Mỗi tài khoản chỉ có 1 hồ sơ SELF',
  KEY idx_ap_patient (patient_id),
  CONSTRAINT fk_accpat_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_accpat_patient FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const OLD_PROFILES = `CREATE TABLE patient_profiles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  owner_user_id BIGINT UNSIGNED NOT NULL COMMENT 'Tài khoản quản lý hồ sơ',
  relationship ENUM('SELF','CHILD','PARENT','SPOUSE','OTHER') NOT NULL DEFAULT 'SELF',
  full_name VARCHAR(200) NOT NULL,
  date_of_birth DATE NULL,
  gender_code VARCHAR(32) NULL,
  phone_number VARCHAR(32) NULL,
  address VARCHAR(255) NULL,
  insurance_number VARCHAR(32) NULL,
  blood_type ENUM('A+','A-','B+','B-','AB+','AB-','O+','O-') NULL,
  allergies TEXT NULL,
  chronic_conditions TEXT NULL,
  self_flag TINYINT GENERATED ALWAYS AS (IF(relationship = 'SELF', 1, NULL)) STORED,
  deleted_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_patient_profiles_one_self (owner_user_id, self_flag) COMMENT 'Mỗi tài khoản chỉ có 1 hồ sơ SELF',
  KEY idx_patient_profiles_owner (owner_user_id),
  CONSTRAINT fk_pp_owner FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_pp_gender FOREIGN KEY (gender_code) REFERENCES reference_codes (code) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

// Ba khoá ngoại đang trỏ tới patient_profiles(id): (bảng, tên khoá, cột)
const FKS = [
  ["bookings", "fk_bookings_profile", "patient_profile_id"],
  ["medical_records", "fk_mr_profile", "patient_profile_id"],
  ["queue_tickets", "fk_qt_profile", "patient_profile_id"],
];

module.exports = {
  up: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(PATIENTS);
    await q(ACCOUNT_PATIENTS);

    // 1) Hồ sơ cũ -> patients (GIỮ NGUYÊN id) + liên kết tài khoản
    await q(`INSERT INTO patients (id, full_name, date_of_birth, gender_code, phone_number, address, insurance_number, blood_type, allergies, chronic_conditions, deleted_at, created_at, updated_at)
             SELECT id, full_name, date_of_birth, gender_code, phone_number, address, insurance_number, blood_type, allergies, chronic_conditions, deleted_at, created_at, updated_at FROM patient_profiles`);
    await q(`INSERT INTO account_patients (user_id, patient_id, relationship, created_at)
             SELECT owner_user_id, id, relationship, created_at FROM patient_profiles`);

    // Gỡ khoá ngoại cũ NGAY bây giờ: bước 2 gán patient_profile_id bằng id của patients mới (không có trong patient_profiles)
    for (const [table, fk] of FKS) await q(`ALTER TABLE ${table} DROP FOREIGN KEY ${fk}`);

    // 2) Vãng lai: mỗi người (họ tên + SĐT) một patients; id mới nằm sau id hồ sơ cũ
    const [[{ oldMax }]] = await q("SELECT COALESCE(MAX(id), 0) AS oldMax FROM patient_profiles");
    await q(`INSERT INTO patients (full_name, phone_number, created_at, updated_at)
             SELECT walk_in_name, walk_in_phone, MIN(created_at), MIN(created_at)
               FROM queue_tickets WHERE booking_id IS NULL AND walk_in_name IS NOT NULL AND patient_profile_id IS NULL
              GROUP BY walk_in_name, walk_in_phone ORDER BY MIN(id)`);
    await q(`UPDATE queue_tickets t JOIN patients p ON p.id > ${Number(oldMax)} AND p.full_name = t.walk_in_name AND p.phone_number <=> t.walk_in_phone
                SET t.patient_profile_id = p.id
              WHERE t.booking_id IS NULL AND t.walk_in_name IS NOT NULL AND t.patient_profile_id IS NULL`);

    // 3) Gắn khoá ngoại mới trỏ patients(id) (id giữ nguyên nên không phải đổi dữ liệu)
    for (const [table, fk, col] of FKS) await q(`ALTER TABLE ${table} ADD CONSTRAINT ${fk} FOREIGN KEY (${col}) REFERENCES patients (id) ON DELETE SET NULL`);

    // 4) Bảng cũ không còn dùng
    await q("DROP TABLE patient_profiles");
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(OLD_PROFILES);
    // Chỉ patients CÓ tài khoản mới đưa lại được (schema cũ bắt buộc owner_user_id). Một patients có nhiều tài khoản: lấy tài khoản đầu tiên.
    await q(`INSERT INTO patient_profiles (id, owner_user_id, relationship, full_name, date_of_birth, gender_code, phone_number, address, insurance_number, blood_type, allergies, chronic_conditions, deleted_at, created_at, updated_at)
             SELECT p.id, a.user_id, a.relationship, p.full_name, p.date_of_birth, p.gender_code, p.phone_number, p.address, p.insurance_number, p.blood_type, p.allergies, p.chronic_conditions, p.deleted_at, p.created_at, p.updated_at
               FROM patients p JOIN (SELECT patient_id, MIN(id) AS first_link FROM account_patients GROUP BY patient_id) f ON f.patient_id = p.id
               JOIN account_patients a ON a.id = f.first_link`);
    for (const [table, fk] of FKS) await q(`ALTER TABLE ${table} DROP FOREIGN KEY ${fk}`);
    for (const [table, , col] of FKS) await q(`UPDATE ${table} SET ${col} = NULL WHERE ${col} IS NOT NULL AND ${col} NOT IN (SELECT id FROM patient_profiles)`);
    for (const [table, fk, col] of FKS) await q(`ALTER TABLE ${table} ADD CONSTRAINT ${fk} FOREIGN KEY (${col}) REFERENCES patient_profiles (id) ON DELETE SET NULL`);
    await q("DROP TABLE account_patients");
    await q("DROP TABLE patients");
  },
};
