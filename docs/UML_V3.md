# UML hệ thống v3 (Mermaid)

> Phản ánh **mã nguồn sau pha 7** (06/12/2026: có huỷ/dời lịch, đánh giá sau khám, độ chính xác ETA). Sơ đồ lớp/quan hệ dữ liệu xem `CSDL_V3.md` (sinh tự động); lý do thiết kế xem `THIET_KE_V3.md`. Các khối `mermaid` hiển thị trực tiếp trên GitHub, VS Code (có plugin) hoặc dán vào mermaid.live để xuất ảnh.

## 1. Tác nhân và ca sử dụng

```mermaid
flowchart LR
  BN([Bệnh nhân])
  LT([Lễ tân])
  BS([Bác sĩ])
  TN([Thu ngân])
  AD([Quản trị viên])
  TV([Màn hình TV phòng khám])
  AI([AI Service])

  subgraph UC[Hệ thống khám bệnh và hàng đợi]
    U1(Đặt lịch hẹn, xác nhận qua email)
    U2(Huỷ / xem lịch hẹn, xem lịch sử khám)
    U3(Check-in bằng mã 8 ký tự hoặc quét QR)
    U4(Theo dõi vị trí và thời gian chờ)
    U5(Đăng ký khám vãng lai)
    U6(Nâng khẩn cấp, dời lượt, chuyển phòng)
    U7(Gọi số, bắt đầu, kết thúc khám, ghi bệnh án và đơn thuốc)
    U8(Thu tiền hoá đơn, QR PayOS)
    U9(Quản lý phòng, lịch trực, người dùng, phân quyền)
    U10(Cấu hình vận hành hàng đợi)
    U11(Xem bản đồ nhiệt, thống kê, nhật ký)
    U12(Hiển thị số đang gọi)
    U13(Dự đoán thời lượng khám)
    U14(Dời lịch hẹn, đánh giá sau khám)
    U15(Xem độ chính xác ETA, điểm đánh giá)
  end

  BN --- U1 & U2 & U3 & U4 & U14
  LT --- U3 & U5 & U6 & U11 & U14
  BS --- U7 & U6
  TN --- U8
  AD --- U9 & U10 & U11 & U15
  TV --- U12
  U4 -. dùng .-> U13
  U13 --- AI
```

## 2. Máy trạng thái

### 2.1 Lịch hẹn (`appointments.status`)

```mermaid
stateDiagram-v2
  [*] --> HELD: đặt lịch (giữ chỗ, chờ email)
  HELD --> CONFIRMED: bệnh nhân bấm link xác nhận
  HELD --> EXPIRED: quá hạn xác nhận (bộ quét nhả slot)
  HELD --> CANCELLED: huỷ
  CONFIRMED --> CANCELLED: huỷ
  CONFIRMED --> FULFILLED: khám xong (cùng giao dịch với hoá đơn)
  CONFIRMED --> NO_SHOW: vắng
  FULFILLED --> [*]
  CANCELLED --> [*]
  EXPIRED --> [*]
  NO_SHOW --> [*]
```

### 2.2 Lượt khám (`visits.status`)

```mermaid
stateDiagram-v2
  [*] --> WAITING: check-in (hẹn) hoặc đăng ký vãng lai
  WAITING --> WAITING: dời lượt (nhường người sau, tối đa MAX_POSTPONE lần) / nâng khẩn cấp / chuyển phòng
  WAITING --> CALLED: bác sĩ gọi số
  CALLED --> CALLED: gọi lại
  CALLED --> IN_PROGRESS: bắt đầu khám
  CALLED --> WAITING: đánh vắng lần 1 (xếp lại cuối hàng)
  CALLED --> NO_SHOW: đánh vắng lần 2 (cần đã gọi đủ MAX_CALLS lần), huỷ lịch hẹn
  IN_PROGRESS --> COMPLETED: kết thúc khám
  WAITING --> CANCELLED: huỷ
  CANCELLED --> WAITING: khôi phục (REVIVE)
  COMPLETED --> [*]: tự tạo hoá đơn UNPAID
  NO_SHOW --> [*]
```

Vé ở trạng thái CALLED quá `AUTO_NOSHOW_MIN` phút mà không ai xử lý thì bộ quét tự đánh vắng theo cùng quy tắc.

MAX_CALLS, MAX_POSTPONE, GRACE_MIN, AUTO_NOSHOW_MIN… là tham số trong `app_settings` (màn `/system/settings`), không phải hằng số cứng.

### 2.3 Hoá đơn (`invoices.status`)

```mermaid
stateDiagram-v2
  [*] --> UNPAID: tạo khi lượt khám COMPLETED
  UNPAID --> PAID: tổng tiền các giao dịch thành công >= số tiền hoá đơn
  UNPAID --> VOID: huỷ
  PAID --> [*]
  VOID --> [*]
```

## 3. Trình tự

### 3.1 Đặt lịch và chống đặt trùng

```mermaid
sequenceDiagram
  actor BN as Bệnh nhân
  participant FE as Frontend
  participant API as bookingService
  participant DB as MySQL
  participant Mail as Email

  BN->>FE: chọn bác sĩ, ngày, khung giờ
  FE->>API: POST /api/patient-book-appointment
  API->>DB: BEGIN; khoá hàng appointment_slots (FOR UPDATE)
  API->>DB: đếm lịch HELD/CONFIRMED của slot
  alt slot đóng hoặc đã đủ sức chứa
    API-->>FE: từ chối (hết chỗ / slot đóng)
  else còn chỗ
    API->>DB: INSERT appointments (HELD) ; COMMIT
    API->>Mail: gửi link xác nhận
    API-->>FE: thành công (chờ xác nhận)
    BN->>FE: bấm link trong email
    FE->>API: POST /api/verify-book-appointment
    API->>DB: HELD -> CONFIRMED
  end
```

Đếm sức chứa **dưới khoá hàng** là cách chống overbooking (không còn cột đếm `current_patients`); kiểm chứng bằng test đồng thời và bước 0 của `scripts/load-queue.js` (150 yêu cầu / sức chứa 5 → đúng 5 thành công).

### 3.2 Check-in → khám → hoá đơn → thanh toán

```mermaid
sequenceDiagram
  actor BN as Bệnh nhân
  actor BS as Bác sĩ
  actor TN as Thu ngân
  participant API as queueService / billingService
  participant DB as MySQL
  participant IO as Socket.io
  participant TV as TV / điện thoại
  participant PAY as PayOS

  BN->>API: POST /api/queue/check-in (mã 8 ký tự)
  API->>DB: tạo visit WAITING, cấp số từ queue_counters
  API->>IO: QUEUE_UPDATED
  BS->>API: POST /api/queue/doctor/call-next
  API->>DB: visit CALLED, ghi visit_calls
  API->>IO: TICKET_CALLED
  IO-->>TV: đổi số, đọc loa; điện thoại nhận thông báo
  BS->>API: POST /tickets/:id/start
  BS->>API: POST /tickets/:id/finish (kèm bệnh án, đơn thuốc, phí khám)
  API->>DB: một giao dịch: visit COMPLETED + encounter + prescription_items + invoice UNPAID + appointment FULFILLED
  TN->>API: GET /api/billing/invoices
  alt thu tại quầy
    TN->>API: POST /api/billing/invoices/:id/pay
  else QR PayOS
    TN->>PAY: tạo link (mô tả INV<id>)
    PAY-->>API: webhook /api/casso/webhook
  end
  API->>DB: INSERT payments (gateway_ref UNIQUE); invoice -> PAID
```

Số tiền luôn lấy từ hoá đơn trong CSDL, không nhận từ client; webhook trùng bị chặn nhờ `gateway_ref` UNIQUE.

### 3.3 Dự đoán thời gian chờ

```mermaid
sequenceDiagram
  participant Q as queueEta
  participant C as aiClient
  participant ML as AI Service (FastAPI)
  participant DB as MySQL

  Q->>C: dự đoán thời lượng theo lô (một lần / bác sĩ)
  alt AI sẵn sàng
    C->>ML: POST đặc trưng các ca đang chờ
    ML-->>C: phút, p10, p90, phiên bản mô hình
    C-->>Q: basis = ml
    Q->>DB: lưu ai_predictions
  else AI lỗi hoặc chưa cấu hình
    C-->>Q: lỗi, dùng dự phòng
    Q->>DB: trung bình thực tế của bác sĩ (ca COMPLETED gần nhất)
    Note over Q: basis = history, hoặc default (DEFAULT_DURATION_MIN)
  end
  Q-->>Q: Wait(Pn) = phần còn lại của ca đang khám + tổng thời lượng người đứng trước
```

### 3.4 Cấu hình vận hành

```mermaid
sequenceDiagram
  actor AD as Quản trị viên
  participant FE as /system/settings
  participant S as settingsService
  participant DB as app_settings
  participant CFG as CONFIG (đối tượng sống)

  AD->>FE: sửa tham số
  FE->>S: PUT /api/settings (cần quyền settings:manage)
  S->>S: kiểm số nguyên, khoảng, đỏ > vàng
  alt hợp lệ
    S->>DB: ghi tất cả trong một giao dịch + nhật ký SETTINGS_UPDATE
    S->>CFG: áp dụng ngay
    Note over CFG: tiến trình khác nạp lại mỗi 30 giây
  else sai
    S-->>FE: 400, không ghi gì
  end
```

### 3.5 Huỷ và dời lịch hẹn

```mermaid
sequenceDiagram
  actor BN as Bệnh nhân
  participant FE as Lịch sử lịch hẹn
  participant API as bookingService
  participant DB as MySQL
  participant N as notificationService
  participant Mail as Email

  BN->>FE: Dời lịch, chọn ngày + khung giờ (cùng bác sĩ)
  FE->>API: POST /api/reschedule-appointment
  API->>DB: BEGIN; khoá hàng lịch hẹn (FOR UPDATE)
  API->>API: changePolicy: CONFIRMED, chưa check-in, < 2 lần, còn >= 2 giờ
  alt vi phạm chính sách
    API-->>FE: 409 (CHECKED_IN / LIMIT_REACHED / TOO_LATE / NOT_CONFIRMED)
  else hợp lệ
    API->>DB: khoá hai slot theo thứ tự (ngày, khung giờ) cố định
    API->>DB: kiểm tra slot mới còn chỗ, chưa qua, không trùng lịch khác
    alt slot mới không dùng được
      API-->>FE: từ chối, giữ nguyên lịch cũ
    else dùng được
      API->>DB: UPDATE appointments (giờ mới, reschedule_count + 1) + INSERT appointment_reschedules; COMMIT
      API->>N: thông báo APPT_RESCHEDULED (dedupeKey theo số lần dời)
      API->>Mail: email báo dời lịch (nếu đã cấu hình gửi thư)
      API-->>FE: thành công
    end
  end
```

Huỷ lịch (`POST /api/cancel-appointment`) dùng cùng cơ chế khoá slot; **lịch đã có vé đang chờ/gọi/khám bị chặn** (`CHECKED_IN`) để không sinh vé mồ côi — người bệnh huỷ vé trong "Vé khám của tôi". Nhắc hẹn đổi khoá chống gửi trùng theo `reschedule_count` nên vẫn nhắc đúng theo giờ mới.

### 3.6 Đánh giá sau khám

```mermaid
sequenceDiagram
  actor BS as Bác sĩ
  actor BN as Bệnh nhân (người đặt lịch)
  participant Q as queueService
  participant F as feedbackService
  participant DB as MySQL
  participant N as notificationService
  actor AD as Quản trị / điều phối

  BS->>Q: kết thúc khám (COMPLETED)
  Q-->>F: việc nền: inviteAfterVisit(visitId)
  F->>DB: lượt khám có người đặt lịch và chưa có đánh giá?
  F->>N: thông báo FEEDBACK_INVITE (dedupeKey theo lượt khám)
  BN->>F: POST /api/feedback (điểm 1-5, góp ý)
  F->>DB: kiểm tra chủ lịch hẹn + trạng thái COMPLETED; INSERT visit_feedback (UNIQUE theo lượt khám)
  AD->>F: GET /api/feedback/summary (analytics:read)
  F->>DB: gom theo ngày, bác sĩ, thời gian chờ thực tế
  F-->>AD: điểm TB, phân bố, tỉ lệ phản hồi, góp ý
```

Bệnh nhân vãng lai không có tài khoản nên không có đánh giá; mỗi lượt khám tối đa một đánh giá (UNIQUE `visit_id`), không sửa sau khi gửi.

### 3.7 Độ chính xác ETA

```mermaid
sequenceDiagram
  participant Q as queueService
  participant DB as MySQL
  actor AD as Quản trị / điều phối
  participant E as etaAccuracy

  Q->>DB: vào hàng: ghi ai_predictions (ETA, baseline TB lịch sử, mốc 15'/người, số người đứng trước)
  Q->>DB: khám xong: điền thời gian chờ thực tế (bắt đầu khám - vào hàng)
  AD->>E: GET /api/queue/eta-accuracy (analytics:read hoặc ai-metrics:read)
  E->>DB: lấy các ca có đủ ETA lẫn thời gian chờ thực tế
  E-->>AD: MAE, độ lệch, % lệch <= 5'/10', phân bố sai số, theo ngày / nguồn / số người trước / bác sĩ
```

Dòng do `scripts/seed-sim-metrics.js` sinh (đánh dấu `features.simulated`) được đếm riêng và màn hình cảnh báo; không dùng làm số đo mô hình.

## 4. Triển khai

```mermaid
flowchart LR
  Browser[Trình duyệt: bệnh nhân, nhân viên, TV] -->|HTTP 3000| Web[web: React build]
  Browser -->|REST + Socket.io 6969| API[api: Node/Express]
  API --> MySQL[(MySQL 8)]
  API -->|tuỳ chọn| Redis[(Redis + BullMQ)]
  API -->|HTTP, token| AI[ai: FastAPI]
  API -->|webhook, link| PayOS[(PayOS)]
  API -->|SMTP| Mail[(Email)]
```

Docker compose (project `clinic-queue`): `web` 3000, `api` 6969, `mysql` 3307, `redis`, `ai`. Redis là tuỳ chọn: thiếu thì nhắc hẹn/job chạy phương án dự phòng trong tiến trình.
