// ESLint (flat config, v9). Chạy: npm run lint
// Chủ ý nhẹ: bắt lỗi thật (biến chưa khai báo, trùng khoá, lệnh không tới được...), không ép định dạng (đã có .prettierrc.json cho ai muốn format).
const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  { ignores: ["node_modules/**", "build/**", "src/public/**", "coverage/**"] },
  js.configs.recommended,
  {
    files: ["**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs", // mã nguồn dùng import/export + require lẫn lộn qua Babel; xem ghi chú dưới cho src/
      globals: { ...globals.node },
    },
    rules: {
      "no-unused-vars": ["warn", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_" }],
      "no-empty": ["warn", { allowEmptyCatch: true }],
      "no-console": "warn", // dùng src/utils/logger.js; scripts/, tests/, migrations/ được phép (xem override)
      // Code cũ có nhiều `new Promise(async ...)` (anti-pattern): để cảnh báo, dọn dần khi sửa từng file (viết lại hàng loạt có rủi ro hồi quy)
      "no-async-promise-executor": "warn",
      "no-prototype-builtins": "off",
      "no-useless-escape": "warn",
      "no-case-declarations": "off",
    },
  },
  {
    // src/ viết theo cú pháp ES module (import/export) rồi Babel biên dịch
    files: ["src/**/*.js"],
    languageOptions: { sourceType: "module" },
  },
  {
    files: ["tests/**/*.js", "scripts/**/*.js", "src/migrations/**/*.js", "src/seeders/**/*.js", "src/utils/logger.js"],
    rules: { "no-console": "off" },
  },
];
