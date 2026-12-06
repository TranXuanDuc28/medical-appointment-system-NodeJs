# Backend – Hệ thống đặt lịch khám và quản lý hàng đợi tích hợp AI

REST API + Socket.io (Node.js, Express 5, Sequelize, MySQL) cho đồ án tốt nghiệp VKU. Backend phụ trách: xác thực/phân quyền, đặt lịch, **hàng đợi khám bệnh thời gian thực**, ETA bằng ML (gọi AI Service), nhắc hẹn/thông báo, cân bằng tải cho bệnh nhân vãng lai, hồ sơ bệnh án + đơn thuốc, thanh toán.

Tổng quan toàn hệ thống: [README gốc](../README.md). Số liệu ML và chỗ khác đề cương: `docs/DIEU_CHINH_SO_VOI_DE_CUONG.md` ở repo gốc.

## Chức năng

| Nhóm | Nội dung | Tài liệu |
|---|---|---|
| Xác thực & phân quyền | JWT + refresh token (cookie httpOnly), **RBAC theo permission** lưu trong DB (admin chỉnh được), default-deny, kiểm tra chủ sở hữu dữ liệu, nhật ký audit, giới hạn tần suất | `src/config/accessRules.js`, `permissions.js` |
| Đặt lịch | Khung giờ theo bác sĩ, giữ chỗ có hạn đến khi xác nhận email (`BOOKING_HOLD_MINUTES`), chặn đặt trùng bằng transaction + khoá dòng | `src/services/bookingService.js` |
| Hàng đợi | Check-in, cấp số thứ tự không trùng, gọi số, bấm giờ, khẩn cấp, dời lượt, vắng mặt, realtime cho bệnh nhân/bác sĩ/TV; ETA; **cân bằng tải vãng lai** (tự chọn bác sĩ chờ ngắn nhất) | [QUEUE_ENGINE.md](QUEUE_ENGINE.md) |
| Tích hợp AI | Gọi AI Service (FastAPI) theo lô, timeout + ngắt mạch, dự phòng (`ml` → `history` → `default`), ghi dự đoán so với thực tế, gợi ý chuyên khoa | [AI_INTEGRATION.md](AI_INTEGRATION.md) |
| Huỷ & dời lịch | `POST /api/reschedule-appointment`: dời sang khung giờ khác **của cùng bác sĩ**, tối đa `MAX_RESCHEDULES` (2) lần, còn ≥ `RESCHEDULE_MIN_HOURS` (2) giờ; khoá hai slot theo thứ tự cố định; nhật ký `appointment_reschedules`, thông báo + email. Lịch đã check-in không huỷ/dời được (huỷ vé thay thế) | `src/services/bookingService.js` |
| Đánh giá sau khám | Mời đánh giá khi khám xong (thông báo `FEEDBACK_INVITE`); `POST /api/feedback` (chỉ người đặt lịch, một lần/lượt khám), `GET /api/feedback/summary` | `src/services/feedbackService.js` |
| Độ chính xác ETA | `GET /api/queue/eta-accuracy`: ETA đã báo vs thời gian chờ thực tế, so với "TB lịch sử × số người" và "15'/người" | `src/services/ai/etaAccuracy.js` |
| Nhắc hẹn & thông báo | Nhắc 24h/2h, cảnh báo "còn N người", API đọc thông báo, socket `NOTIFICATION_NEW`, FCM push | [REMINDERS.md](REMINDERS.md) |
| Bệnh án & thanh toán | Hồ sơ khám (`medical_records`), đơn thuốc PDF gửi email (BullMQ), PayOS / Casso webhook | |
| Nội dung & khác | Chuyên khoa, phòng khám/cơ sở y tế, gói khám, cẩm nang, câu hỏi khảo sát, chat bác sĩ–bệnh nhân, đa ngôn ngữ vi/en | |

## Công nghệ

Node.js 22 · Express 5 · Sequelize 6 + MySQL 8 · Socket.io 4 · BullMQ + Redis (**tuỳ chọn**) · Nodemailer · PDFKit/Puppeteer · Firebase Admin (FCM) · Babel (chạy dev) · `node:test` + supertest.

## Cài đặt và chạy

Cần: Node.js 22, MySQL 8. (Redis và AI Service không bắt buộc.)

```bash
cd backend
npm install
cp .env.example .env      # điền các biến [BẮT BUỘC] bên dưới
npm run db:create         # tạo database
npm run db:migrate        # schema v2 (baseline + cột hàng đợi)
npm run db:seed           # danh mục tham chiếu (vai trò, trạng thái, khung giờ...)
npm run dev               # http://localhost:6969
```

Thiếu biến bắt buộc thì server **từ chối khởi động** (xem `src/config/env.js`). RBAC được đồng bộ vào DB mỗi lần khởi động; nếu báo lỗi đồng bộ RBAC nghĩa là chưa chạy migration.

### Biến môi trường chính (đầy đủ trong `.env.example`, có chú thích từng biến)

| Biến | Ý nghĩa |
|---|---|
| `PORT` | Cổng (mặc định **6969**). Frontend trỏ tới đây qua `REACT_APP_BACKEND_URL` |
| `DB_HOST` `DB_PORT` `DB_DIALECT` `DB_USERNAME` `DB_PASSWORD` `DB_DATABASE_NAME` | **[Bắt buộc]** MySQL |
| `JWT_SECRET` `JWT_REFRESH_SECRET` | **[Bắt buộc]**, hai giá trị **khác nhau**, ≥ 32 ký tự khi production |
| `URL_REACT` `CORS_ORIGINS` | Origin frontend (CORS, link xác nhận email) |
| `EMAIL_APP` `EMAIL_APP_PASSWORD` | Gmail SMTP gửi email xác nhận, đơn thuốc |
| `PAYOS_*` `CASSO_*` | Thanh toán |
| `FIREBASE_*` | FCM push (thiếu → chạy chế độ giả lập, chỉ in log) |
| `REDIS_URL` `REDIS_HOST` `REDIS_PORT` | Tuỳ chọn. Không có Redis: cache dùng bộ nhớ, email gửi trực tiếp, nhắc hẹn chạy bằng `setInterval` |
| `AI_SERVICE_URL` `AI_SERVICE_TOKEN` `AI_TIMEOUT_MS` `AI_CIRCUIT_*` | AI Service. **Để trống `AI_SERVICE_URL` = tắt AI** (ETA dùng trung bình lịch sử) |
| `REMINDERS_ENABLED` `REMINDER_SCAN_SECONDS` `REMINDER_AHEAD_THRESHOLDS` | Nhắc hẹn |
| `BOOKING_HOLD_MINUTES` | Thời gian giữ chỗ khi chưa xác nhận email |
| `MAX_RESCHEDULES` `RESCHEDULE_MIN_HOURS` | Số lần dời lịch tối đa (mặc định 2) và số giờ tối thiểu trước giờ khám để được dời (mặc định 2) |
| `EMAIL_DISABLED` | `true` = không gửi email dời lịch (email cũng tự tắt khi chạy test hoặc thiếu `EMAIL_APP`) |
| `LOG_LEVEL` | `silent` \| `error` \| `warn` \| `info` (mặc định) \| `debug` — mức log của `src/utils/logger.js` |

## Scripts

| Lệnh | Việc làm |
|---|---|
| `npm run dev` | Chạy dev (nodemon + babel-node) |
| `npm run build` / `npm start` | Biên dịch vào `build/` / chạy bản đã biên dịch |
| `npm test` | Test không cần DB (phân quyền, luật hàng đợi, client AI, tính toán ETA/đánh giá...) |
| `npm run lint` / `lint:fix` | ESLint (`eslint.config.js`): 0 lỗi; cảnh báo còn lại là code cũ |
| `RUN_DB_TESTS=1 npm test` | Thêm test trên **MySQL thật**: đặt lịch đồng thời, lõi hàng đợi, RBAC, tích hợp AI, cân bằng tải, nhắc hẹn, thông báo. Chạy tuần tự; tạo dữ liệu tạm rồi tự dọn |
| `npm run demo:reset -- --yes` | **Đặt lại dữ liệu demo về trạng thái sạch** (không có `--yes` chỉ in kế hoạch): xoá vé hàng đợi và hoá đơn vãng lai của hôm nay, xoá lịch hẹn hôm nay của `benhnhan1/2@demo.local` rồi tạo lại đúng khung giờ của ca hiện tại, dọn dữ liệu rác do test (`qtest-*`, `aitest-*`, phòng `QT*`/`AI*`/`QS*`/`QB*`). Không đụng tài khoản, bác sĩ, lịch hẹn của người khác và các ngày khác. Trong Docker: `docker compose exec api node scripts/demo-reset.js --yes`. Dùng trước buổi trình diễn và trước khi chạy E2E |
| `npm run db:backup` / `node scripts/db-backup.js --restore <file> --into <db>` | Sao lưu và khôi phục CSDL của stack Docker (mặc định lưu ra `../backups`, ngoài repo). Khôi phục vào CSDL đang dùng cần `--yes`. **Chạy trước mỗi pha thiết kế lại v3** (xem `docs/THIET_KE_V3.md`) |
| `node scripts/verify-data.js --save/--compare <file.json>` | Chụp/so các chỉ số nghiệp vụ (số lịch hẹn theo trạng thái, vé, tiền đã thu…) trước và sau mỗi pha; thoát mã 1 nếu lệch hoặc vi phạm bất biến |
| `node scripts/legacy-fixture.js` | Dựng dữ liệu mẫu đủ mọi trường hợp biên của schema cũ để diễn tập di chuyển dữ liệu; chỉ chạy trên CSDL có tên kết thúc `_fixture` |

> Chạy test có DB trên MySQL của Docker compose (cổng 3307): đặt `DB_HOST=127.0.0.1 DB_PORT=3307 DB_USERNAME=clinic DB_PASSWORD=demo_clinic_pw DB_DATABASE_NAME=clinic_queue DB_DIALECT=mysql` cùng `RUN_DB_TESTS=1`. Test dùng bác sĩ/phòng/lịch riêng (email `qtest-*`, `aitest-*`) nên không đụng dữ liệu demo; chạy lặp lại được. Vẫn nên dọn hàng đợi hôm nay trước (các test cân bằng tải/heatmap đếm theo bác sĩ demo).
| `npm run db:migrate` / `db:migrate:undo` / `db:seed` / `db:reset` | Quản lý schema (`db:reset` **xoá và dựng lại DB**) |
| `npm run db:import-v1` | Chuyển dữ liệu từ DB v1 cũ sang v2 |
| `npm run smoke:queue` · `smoke:ai` · `smoke:e2e` | Chạy thử đầu-cuối trên server đang chạy (hàng đợi / AI thật / luồng chính) |
| `npm run smoke:reschedule` | Dời/huỷ lịch qua router thật (đủ xác thực + phân quyền), tự dọn dữ liệu |
| `npm run smoke:pdf` | Xuất PDF đơn thuốc thật (puppeteer) + nạp nodemailer; chạy sau mỗi lần nâng hai thư viện này |
| `npm run seed:sim-metrics` | Sinh ETA + đánh giá **MÔ PHỎNG** (có nhãn, `--yes` để ghi, `--purge --yes` để xoá) cho màn hình demo; cần `seed-history` trước. **Không dùng làm số liệu thật** |

> Test DB dùng đúng CSDL trong `.env`. Nên trỏ tới DB thử nghiệm, không phải DB đang có dữ liệu thật. Nếu một lần chạy bị ngắt giữa chừng có thể còn dữ liệu tạm mồ côi (email `qtest-*`, `aitest-*`, `ntest-*`, `rmtest-*`; phòng `QT*`/`AI*`/`QB*`) làm test sau hỏng — cần xoá tay.

## API

Mọi route `/api/*` đi qua `accessControl` và bảng `src/config/accessRules.js` (**route không khai báo thì bị 403**). Phản hồi dạng `{ errCode, errMessage, data }` (`errCode: 0` là thành công).

| Nhóm | Đường dẫn tiêu biểu |
|---|---|
| Xác thực | `/api/register` · `/api/login` · `/api/logout` · `/api/refresh-token` |
| Người dùng & RBAC | `/api/get_all_users` · `/api/rbac/roles` · `/api/rbac/permissions` · `/api/rbac/audit-logs` |
| Hàng đợi | `/api/queue/check-in` · `/walk-in` · `/walk-in/suggest` · `/doctor/call-next` · `/doctor/board` · `/tickets/:id/{call,start,finish,no-show,postpone,emergency,cancel}` · `/my-tickets` · `/rooms…` |
| AI | `/api/ai/triage` · `/api/ai/status` · `/api/ai/metrics` |
| Thông báo | `/api/notifications` · `/unread-count` · `/:id/read` · `/read-all` |
| Đặt lịch, bác sĩ, nội dung | `/api/patient-book-appointment`, `/api/get_schedule_doctor_by_date`, `/api/packages`, `/api/facilities`… |

Chi tiết tham số, quyền và mã lỗi của hàng đợi/AI/thông báo nằm trong ba file tài liệu ở trên.

## Socket.io

Xác thực bằng JWT lúc handshake (cookie `jwt` hoặc `auth.token`); khách chưa đăng nhập chỉ xem/đặt slot. Phòng: `user:<id>` (bệnh nhân), `queue:doctor:<id>` (bác sĩ), `queue:room:<id>` (TV/bảng phòng).

| Sự kiện (server → client) | Ý nghĩa |
|---|---|
| `QUEUE_UPDATED` | Thay đổi trong phòng (không có tên bệnh nhân) |
| `TICKET_CALLED` | Gọi số, kèm câu đọc tiếng Việt cho TV |
| `QUEUE_TICKET_UPDATED` | Vé của bệnh nhân (vị trí + ETA) |
| `DOCTOR_QUEUE_UPDATED` | Nhắc bảng bác sĩ tải lại |
| `NOTIFICATION_NEW` | Thông báo mới |

## Cấu trúc

```text
src/
├── config/        env, CORS, accessRules (phân quyền), permissions, Firebase, PayOS
├── controllers/   nhận request, gọi service
├── middleware/    JWT, accessControl, ownership/policies, rateLimit
├── models/        Sequelize (schema v2: snake_case trong DB, camelCase trong code)
├── services/      bookingService, rbacService, notificationService, reminder*, queue/, ai/ ...
├── socket/        Socket.io: chat, đặt slot, hàng đợi
├── utils/         dateKey, queueBus (bus sự kiện nội bộ), queue (BullMQ email), redis
├── migrations/    baseline-schema + queue-engine-columns (cũ trong _legacy/)
└── seeders/       danh mục tham chiếu
scripts/           tạo/migrate DB, chuyển dữ liệu v1→v2, smoke test
tests/             node:test
```

## Hạn chế đã biết

- Dùng Docker qua `docker-compose.yml` ở repo cha (Node 22, Alpine). Xuất PDF đơn thuốc **trong container chưa được kiểm chứng** (Chromium của puppeteer thường cần thư viện hệ thống mà ảnh Alpine không có); trên máy dev đã kiểm bằng `npm run smoke:pdf`.
- Chưa có SMS (nhắc hẹn qua thông báo trong ứng dụng + push; email cho xác nhận lịch, dời lịch, đơn thuốc, thanh toán). Dời lịch chưa cho đổi bác sĩ.
- Bão check-in đồng thời p95 vài giây (khoá phòng để số thứ tự không trùng): xem `LOAD_TEST.md`.
- Ước tính thời gian khám của mô hình ML hiện huấn luyện trên dữ liệu mô phỏng; xem tài liệu AI để biết cách tái huấn luyện bằng log thật.
