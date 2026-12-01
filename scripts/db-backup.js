/**
 * SAO LƯU / KHÔI PHỤC CSDL của stack Docker compose (service `mysql`). Dùng TRƯỚC mỗi pha thiết kế lại v3.
 *
 *   node scripts/db-backup.js                         -> sao lưu ra <thư mục cha dự án>/backups/<db>-<thời gian>.sql
 *   node scripts/db-backup.js --out đường/dẫn.sql     -> sao lưu ra file chỉ định
 *   node scripts/db-backup.js --restore file.sql --into <tên_db> [--yes]
 *        khôi phục vào CSDL <tên_db> (tạo nếu chưa có). Ghi đè CSDL đang dùng (`clinic_queue`) cần thêm --yes.
 *
 * Yêu cầu: `docker compose up -d` đã chạy. Mặc định thư mục backups nằm NGOÀI các repo git (không bị đẩy lên GitHub).
 * Biến môi trường: COMPOSE_FILE (mặc định ../docker-compose.yml), DB_NAME (mặc định clinic_queue), BACKUP_DIR.
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const COMPOSE = process.env.COMPOSE_FILE || path.join(__dirname, "..", "..", "docker-compose.yml");
const DB = process.env.DB_NAME || "clinic_queue";
const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; };
const has = (name) => process.argv.includes(name);
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
const safeDbName = (n) => { if (!/^[A-Za-z0-9_]{1,64}$/.test(n || "")) throw new Error(`Tên CSDL không hợp lệ: ${n}`); return n; };

const compose = (args, opts = {}) => spawn("docker", ["compose", "-f", COMPOSE, ...args], { stdio: ["pipe", "pipe", "inherit"], ...opts });

const backup = (file) => new Promise((resolve, reject) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = fs.createWriteStream(file);
  const p = compose(["exec", "-T", "mysql", "sh", "-c", `mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --no-tablespaces --default-character-set=utf8mb4 ${safeDbName(DB)} 2>/dev/null`]);
  p.stdout.pipe(out);
  p.on("error", reject);
  p.on("close", (code) => {
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (code !== 0 || size < 1000) return reject(new Error(`mysqldump lỗi (mã ${code}, ${size} byte)`));
    resolve(size);
  });
});

const restore = (file, db) => new Promise((resolve, reject) => {
  const name = safeDbName(db);
  const p = compose(["exec", "-T", "mysql", "sh", "-c", `mysql -uroot -p"$MYSQL_ROOT_PASSWORD" --default-character-set=utf8mb4 -e 'CREATE DATABASE IF NOT EXISTS \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; GRANT ALL ON \`${name}\`.* TO "'"$MYSQL_USER"'"@"%"' && mysql -uroot -p"$MYSQL_ROOT_PASSWORD" --default-character-set=utf8mb4 ${name} 2>/dev/null`]);
  fs.createReadStream(file).pipe(p.stdin);
  p.on("error", reject);
  p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`mysql nạp lỗi (mã ${code})`))));
});

(async () => {
  try {
    const restoreFile = arg("--restore");
    if (restoreFile) {
      const into = arg("--into");
      if (!into) throw new Error("Thiếu --into <tên_db> (không tự ghi đè CSDL đang dùng).");
      if (!fs.existsSync(restoreFile)) throw new Error(`Không thấy file ${restoreFile}`);
      if (into === DB && !has("--yes")) throw new Error(`Sẽ GHI ĐÈ CSDL đang dùng (${DB}). Thêm --yes nếu chắc chắn.`);
      await restore(restoreFile, into);
      console.log(`Đã khôi phục ${restoreFile} vào CSDL ${into}.`);
      return;
    }
    const dir = process.env.BACKUP_DIR || path.join(__dirname, "..", "..", "..", "backups");
    const file = arg("--out") || path.join(dir, `${DB}-${stamp()}.sql`);
    const size = await backup(file);
    console.log(`Đã sao lưu ${DB} -> ${path.resolve(file)} (${(size / 1024).toFixed(0)} KB)`);
  } catch (e) {
    console.error("❌", e.message);
    process.exitCode = 1;
  }
})();
