"use strict";
/**
 * V3 PHA 6b — MỘT BỆNH VIỆN (đóng nốt L9: "đa cơ sở nửa vời").
 *   clinics + clinic_translations  →  hospital_profile + hospital_profile_translations (đúng 1 dòng, CHECK id = 1)
 *   rooms.clinic_id, doctor_profiles.clinic_id : bỏ (chỉ còn một cơ sở nên cột luôn trỏ về cùng một dòng)
 *   rooms: UNIQUE (clinic_id, code) → UNIQUE (code)
 *
 * Tên bảng KHÔNG dùng "facility/facilities": `facilities` đã là danh bạ cơ sở y tế bên ngoài (module riêng, có gói khám).
 *
 * Nếu CSDL cũ có HƠN MỘT phòng khám: giữ lại phòng khám có nhiều phòng + bác sĩ nhất (hoà thì id nhỏ nhất) làm "bệnh viện";
 * các phòng khám còn lại vẫn nằm nguyên trong legacy_clinics / legacy_clinic_translations. Phòng và bác sĩ của chúng được gộp
 * vào bệnh viện duy nhất; mã phòng trùng nhau giữa các cơ sở được thêm hậu tố "-<id cơ sở cũ>" (mã gốc ghi ở legacy_clinic_links).
 *
 * `down` dựng lại clinics từ bản lưu (giữ id cũ), ghi nội dung hiện tại của bệnh viện đè lên phòng khám đã giữ, khôi phục clinic_id
 * theo legacy_clinic_links (dòng tạo sau pha này gán về phòng khám đã giữ) và mã phòng gốc; rồi bỏ các bảng mới và bảng lưu trữ.
 * DDL của MySQL không nằm trong giao dịch: nếu lỗi giữa chừng, khôi phục từ bản sao lưu rồi chạy lại.
 */
const ENGINE = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci";
const TS = `created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`;

module.exports = {
  up: async (queryInterface) => {
    const q = (sql, o) => queryInterface.sequelize.query(sql, o);
    const rows = async (sql) => (await q(sql))[0];

    // 1) Lưu trữ nguyên trạng trước khi đụng vào bất cứ thứ gì
    await q(`CREATE TABLE legacy_clinics (
      id BIGINT UNSIGNED NOT NULL, image LONGBLOB NULL, phone_number VARCHAR(32) NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NULL, updated_at DATETIME NULL, kept TINYINT(1) NOT NULL DEFAULT 0, PRIMARY KEY (id)
    ) ${ENGINE}`);
    await q(`CREATE TABLE legacy_clinic_translations (
      id BIGINT UNSIGNED NOT NULL, clinic_id BIGINT UNSIGNED NOT NULL, lang CHAR(2) NOT NULL, name VARCHAR(255) NOT NULL, address VARCHAR(255) NULL,
      description MEDIUMTEXT NULL, content_markdown MEDIUMTEXT NULL, content_html MEDIUMTEXT NULL, created_at DATETIME NULL, updated_at DATETIME NULL,
      PRIMARY KEY (id), KEY idx_lct_clinic (clinic_id)
    ) ${ENGINE}`);
    await q(`CREATE TABLE legacy_clinic_links (
      table_name VARCHAR(32) NOT NULL, row_id BIGINT UNSIGNED NOT NULL, clinic_id BIGINT UNSIGNED NOT NULL, old_code VARCHAR(32) NULL,
      PRIMARY KEY (table_name, row_id)
    ) ${ENGINE}`);
    await q(`INSERT INTO legacy_clinics (id, image, phone_number, is_active, created_at, updated_at) SELECT id, image, phone_number, is_active, created_at, updated_at FROM clinics`);
    await q(`INSERT INTO legacy_clinic_translations SELECT id, clinic_id, lang, name, address, description, content_markdown, content_html, created_at, updated_at FROM clinic_translations`);
    await q(`INSERT INTO legacy_clinic_links (table_name, row_id, clinic_id, old_code) SELECT 'rooms', id, clinic_id, code FROM rooms`);
    await q(`INSERT INTO legacy_clinic_links (table_name, row_id, clinic_id) SELECT 'doctor_profiles', doctor_id, clinic_id FROM doctor_profiles`);

    // 2) Chọn phòng khám được giữ
    const pick = await rows(`
      SELECT c.id,
             (SELECT COUNT(*) FROM rooms r WHERE r.clinic_id = c.id) + (SELECT COUNT(*) FROM doctor_profiles d WHERE d.clinic_id = c.id) AS weight
        FROM clinics c ORDER BY weight DESC, c.id ASC LIMIT 1`);
    const kept = pick.length ? Number(pick[0].id) : null;
    const [[cnt]] = await q("SELECT COUNT(*) n FROM clinics");

    // 3) Bảng mới (đúng một dòng)
    await q(`CREATE TABLE hospital_profile (
      id TINYINT UNSIGNED NOT NULL DEFAULT 1, image LONGBLOB NULL, phone_number VARCHAR(32) NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
      ${TS}, PRIMARY KEY (id), CONSTRAINT chk_hospital_profile_single CHECK (id = 1)
    ) ${ENGINE}`);
    await q(`CREATE TABLE hospital_profile_translations (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, hospital_id TINYINT UNSIGNED NOT NULL DEFAULT 1, lang CHAR(2) NOT NULL, name VARCHAR(255) NOT NULL,
      address VARCHAR(255) NULL, description MEDIUMTEXT NULL, content_markdown MEDIUMTEXT NULL, content_html MEDIUMTEXT NULL, ${TS},
      PRIMARY KEY (id), UNIQUE KEY uq_hospital_translations (hospital_id, lang),
      CONSTRAINT chk_hospital_translations_lang CHECK (lang IN ('vi','en')),
      CONSTRAINT fk_ht_hospital FOREIGN KEY (hospital_id) REFERENCES hospital_profile (id) ON DELETE CASCADE
    ) ${ENGINE}`);
    if (kept !== null) {
      await q(`INSERT INTO hospital_profile (id, image, phone_number, is_active, created_at, updated_at) SELECT 1, image, phone_number, is_active, created_at, updated_at FROM clinics WHERE id = ${kept}`);
      await q(`INSERT INTO hospital_profile_translations (hospital_id, lang, name, address, description, content_markdown, content_html, created_at, updated_at)
               SELECT 1, lang, name, address, description, content_markdown, content_html, created_at, updated_at FROM clinic_translations WHERE clinic_id = ${kept}`);
      await q(`UPDATE legacy_clinics SET kept = 1 WHERE id = ${kept}`);
    }

    // 4) Mã phòng trùng giữa các cơ sở → thêm hậu tố cho phòng của cơ sở không được giữ (trước khi đổi ràng buộc UNIQUE)
    const keptSql = kept === null ? 0 : kept;
    const [[dup]] = await q(`SELECT COUNT(*) n FROM rooms r JOIN (SELECT code FROM rooms GROUP BY code HAVING COUNT(*) > 1) d ON d.code = r.code WHERE r.clinic_id <> ${keptSql}`);
    await q(`UPDATE rooms r JOIN (SELECT code FROM rooms GROUP BY code HAVING COUNT(*) > 1) d ON d.code = r.code
              SET r.code = LEFT(CONCAT(r.code, '-', r.clinic_id), 32) WHERE r.clinic_id <> ${keptSql}`);

    // 5) Đổi cấu trúc rooms, doctor_profiles
    await q("ALTER TABLE rooms DROP FOREIGN KEY fk_rooms_clinic");
    await q("ALTER TABLE rooms DROP INDEX uq_rooms_code");
    await q("ALTER TABLE rooms DROP COLUMN clinic_id");
    await q("ALTER TABLE rooms ADD UNIQUE KEY uq_rooms_code (code)");
    await q("ALTER TABLE doctor_profiles DROP FOREIGN KEY fk_dp_clinic");
    await q("ALTER TABLE doctor_profiles DROP INDEX idx_dp_clinic");
    await q("ALTER TABLE doctor_profiles DROP COLUMN clinic_id");

    // 6) Bỏ bảng cũ (đã lưu trữ ở bước 1)
    await q("DROP TABLE clinic_translations");
    await q("DROP TABLE clinics");
    console.log(`[migration] ${cnt.n} phòng khám → bệnh viện duy nhất (giữ id cũ ${kept}); ${dup.n} mã phòng trùng đổi hậu tố`);
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[hp]] = await q("SELECT COUNT(*) n FROM hospital_profile");
    const [keptRow] = (await q("SELECT id FROM legacy_clinics WHERE kept = 1 LIMIT 1"))[0];
    let keptId = keptRow ? Number(keptRow.id) : null;

    await q(`CREATE TABLE clinics (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, image LONGBLOB NULL, phone_number VARCHAR(32) NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
      ${TS}, PRIMARY KEY (id)
    ) ${ENGINE}`);
    await q(`CREATE TABLE clinic_translations (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, clinic_id BIGINT UNSIGNED NOT NULL, lang CHAR(2) NOT NULL, name VARCHAR(255) NOT NULL, address VARCHAR(255) NULL,
      description MEDIUMTEXT NULL, content_markdown MEDIUMTEXT NULL, content_html MEDIUMTEXT NULL, ${TS},
      PRIMARY KEY (id), UNIQUE KEY uq_clinic_translations (clinic_id, lang),
      CONSTRAINT chk_clinic_translations_lang CHECK (lang IN ('vi','en')),
      CONSTRAINT fk_ct_clinic FOREIGN KEY (clinic_id) REFERENCES clinics (id) ON DELETE CASCADE
    ) ${ENGINE}`);
    await q(`INSERT INTO clinics (id, image, phone_number, is_active, created_at, updated_at) SELECT id, image, phone_number, is_active, COALESCE(created_at, NOW()), COALESCE(updated_at, NOW()) FROM legacy_clinics`);
    await q(`INSERT INTO clinic_translations (id, clinic_id, lang, name, address, description, content_markdown, content_html, created_at, updated_at)
             SELECT id, clinic_id, lang, name, address, description, content_markdown, content_html, COALESCE(created_at, NOW()), COALESCE(updated_at, NOW()) FROM legacy_clinic_translations`);

    if (hp.n > 0) {
      if (keptId === null) { // pha này chạy khi chưa có phòng khám nào, bệnh viện tạo sau đó
        const [r] = await q("INSERT INTO clinics (image, phone_number, is_active) SELECT image, phone_number, is_active FROM hospital_profile WHERE id = 1");
        keptId = Number(r);
      } else {
        await q(`UPDATE clinics c JOIN hospital_profile h ON h.id = 1 SET c.image = h.image, c.phone_number = h.phone_number, c.is_active = h.is_active WHERE c.id = ${keptId}`);
        await q(`DELETE FROM clinic_translations WHERE clinic_id = ${keptId}`);
      }
      await q(`INSERT INTO clinic_translations (clinic_id, lang, name, address, description, content_markdown, content_html, created_at, updated_at)
               SELECT ${keptId}, lang, name, address, description, content_markdown, content_html, created_at, updated_at FROM hospital_profile_translations WHERE hospital_id = 1`);
    }

    // rooms: khôi phục clinic_id + mã gốc
    await q("ALTER TABLE rooms DROP INDEX uq_rooms_code");
    await q("ALTER TABLE rooms ADD COLUMN clinic_id BIGINT UNSIGNED NULL AFTER id");
    await q("UPDATE rooms r JOIN legacy_clinic_links l ON l.table_name = 'rooms' AND l.row_id = r.id SET r.clinic_id = l.clinic_id, r.code = COALESCE(l.old_code, r.code)");
    if (keptId !== null) await q(`UPDATE rooms SET clinic_id = ${keptId} WHERE clinic_id IS NULL`);
    await q("ALTER TABLE rooms MODIFY clinic_id BIGINT UNSIGNED NOT NULL");
    await q("ALTER TABLE rooms ADD UNIQUE KEY uq_rooms_code (clinic_id, code)");
    await q("ALTER TABLE rooms ADD CONSTRAINT fk_rooms_clinic FOREIGN KEY (clinic_id) REFERENCES clinics (id) ON DELETE CASCADE");

    // doctor_profiles
    await q("ALTER TABLE doctor_profiles ADD COLUMN clinic_id BIGINT UNSIGNED NULL AFTER specialty_id");
    await q("UPDATE doctor_profiles d JOIN legacy_clinic_links l ON l.table_name = 'doctor_profiles' AND l.row_id = d.doctor_id SET d.clinic_id = l.clinic_id");
    if (keptId !== null) await q(`UPDATE doctor_profiles SET clinic_id = ${keptId} WHERE clinic_id IS NULL`);
    await q("ALTER TABLE doctor_profiles MODIFY clinic_id BIGINT UNSIGNED NOT NULL");
    await q("ALTER TABLE doctor_profiles ADD KEY idx_dp_clinic (clinic_id)");
    await q("ALTER TABLE doctor_profiles ADD CONSTRAINT fk_dp_clinic FOREIGN KEY (clinic_id) REFERENCES clinics (id) ON DELETE RESTRICT");

    await q("DROP TABLE hospital_profile_translations");
    await q("DROP TABLE hospital_profile");
    await q("DROP TABLE legacy_clinic_links");
    await q("DROP TABLE legacy_clinic_translations");
    await q("DROP TABLE legacy_clinics");
  },
};
