# Thiết kế lại v3: lấy "lượt khám" làm trung tâm cho một phòng khám đa khoa

> Trạng thái: **ĐÃ CHỐT 01/12/2026 (bốn quyết định ở mục 6) — đang thực hiện, pha 0, 1, 3, 4 xong.** Tác giả: nhóm backend.
> Mục tiêu: hệ thống khớp quy trình khám thực tế của một **phòng khám đa khoa** (một cơ sở), không còn các điểm vá do mô hình dữ liệu.

## 1. Nguyên tắc

1. **Một cơ sở.** Bỏ khái niệm nhiều bệnh viện/phòng khám khỏi mô hình (xem 3.1). Thông tin cơ sở và các tham số vận hành là cấu hình, không phải bảng nghiệp vụ.
2. **Mọi người đến khám đều là một "lượt khám" (visit)**, dù đặt lịch trước hay vãng lai. Lịch hẹn chỉ là *cách sinh ra* lượt khám.
3. **Mỗi khái niệm một vòng đời riêng:** lịch hẹn (giữ chỗ) ≠ lượt khám (hàng đợi + khám) ≠ hoá đơn (thanh toán). Không dùng chung một dãy mã trạng thái.
4. **Ràng buộc nằm ở CSDL** (khoá ngoại, `CHECK`, `UNIQUE`, cột sinh tự động), code chỉ bổ sung.
5. **Đổi từng bước, mỗi bước đều xanh** (test + E2E hiện có là lưới an toàn), mỗi bước hoàn tác được. Không đập đi làm lại một lần.

## 2. Hiện trạng: giữ gì, lệch ở đâu

**Giữ nguyên (đã đúng):** `users` (xoá mềm, `token_version`), `rbac_*`, `access_audit_logs`, `patient_profiles` (đã tách *người được khám* khỏi *tài khoản*, có `self_flag` sinh tự động), `reference_codes` cho danh mục tĩnh, các khoá ngoại và `CHECK`, `queue_events`, `ai_predictions`, `ml_model_versions`. Các mô-đun nội dung (cẩm nang, gói khám, câu hỏi, chatbot, thông báo, phản hồi) **không thuộc phạm vi** đợt này.

**Lệch so với quy trình thực tế (kèm bằng chứng đã gặp khi làm):**

| # | Điểm lệch | Bằng chứng | Hậu quả |
|---|---|---|---|
| L1 | Bệnh nhân vãng lai không có hồ sơ bệnh nhân: chỉ có `walk_in_name/phone` ngay trên vé | `queue_tickets.walk_in_name` | không có lịch sử khám, không tái khám được, dữ liệu huấn luyện ML nghèo (không biết lần đầu/tái khám) |
| L2 | Ba vòng đời chồng nhau: `bookings.status_code` S1–S6 (giữ chỗ + khám + thu tiền), `queue_tickets.status`, `payments` | hoàn thành vé không đổi trạng thái lịch hẹn; phải thêm cờ `booking.status` để nhắc bác sĩ | hai nơi cùng nói "đã khám xong" và có thể lệch |
| L3 | Hoá đơn gắn với lịch hẹn; vé vãng lai không có chỗ ghi tiền | `payments.booking_id NOT NULL` → phải vá bằng thêm cột `queue_ticket_id` + `CHECK` (một trong hai) | hai "chủ" cho một hoá đơn, chi tiết tiền nằm trong cột `description` dạng JSON |
| L4 | Số người đã đặt là cột đếm cập nhật tay | `schedules.current_patients` lệch (khung T3 = 2 dù không có lịch) | số chỗ trống sai |
| L5 | Khung giờ là mã chuỗi T1–T8 + JSON `meta`, mã trạng thái S1–S6 ý nghĩa nằm trong code | `slotMeta()` phải parse JSON | không ràng buộc được giờ bắt đầu < giờ kết thúc |
| L6 | Số lần gọi chỉ là một số đếm; ưu tiên là ENUM 3 giá trị, lý do khẩn cấp nằm trong JSON sự kiện | `call_count`, `priority` | không biết ai gọi lúc nào; thiếu trẻ nhỏ/thai phụ/khuyết tật (trẻ nhỏ chỉ gộp chung "ELDERLY") |
| L7 | Đơn thuốc nằm trong một cột JSON của `medical_records.description` | baseline schema | không truy vấn/thống kê được, không tính tiền thuốc từ dữ liệu |
| L8 | Lớp chuyển đổi hình dạng dữ liệu cho API cũ (`legacyShapes`, `legacyDoctor`, `legacyMisc`) | ~336 dòng | giao diện còn phụ thuộc cấu trúc cũ |
| L9 | Mô hình đa cơ sở nửa vời: `clinic_id` có ở phòng và hồ sơ bác sĩ nhưng nhân viên/TV không gắn cơ sở, đăng ký vãng lai không bắt buộc cơ sở | `loadWalkInCandidates({ clinicId })` tuỳ chọn | có thể xếp bệnh nhân sang bác sĩ cơ sở khác nếu có hơn một cơ sở |
| L10 | **Bệnh án chỉ được ghi bởi job gửi email nền** (`prepareRemedyDataAndSaveHistory` trong hàng đợi BullMQ, sau khi dựng PDF và gọi PayOS), không nằm trong giao dịch đổi trạng thái S2→S3 | `src/utils/queue.js`; `sendRemedyService` chỉ đổi trạng thái + tạo hoá đơn tạm rồi "đẩy việc" | job lỗi/Redis tắt thì lịch ở S3 **không có bệnh án** (dữ liệu mẫu có đúng ca này) — hai thứ phải cùng thành công hoặc cùng thất bại |

## 3. Mô hình đích

### 3.1 Cơ sở và cấu hình (giải quyết L9)
- `clinics` + `clinic_translations` → **`facility`** (đúng 1 dòng, `CHECK (id = 1)`): tên, địa chỉ, giờ làm việc, múi giờ, logo.
- **`app_settings`** (`key`, `value` JSON, `updated_by`, `updated_at`): gom các tham số đang nằm rải rác trong code/biến môi trường: số lần gọi tối đa, thời gian tự đánh vắng, số lần dời lượt, ân hạn đến trễ, phút mở cửa tự check-in, ngưỡng nhiệt phòng. Admin chỉnh được, có nhật ký.
- Bỏ `clinic_id` khỏi `rooms`, `doctor_profiles`. Nhãn "Phòng khám" trong menu quản trị → "Thông tin cơ sở".

### 3.2 Người bệnh (giải quyết L1)
- **`patients`**: người được khám (họ tên, ngày sinh, giới, điện thoại, địa chỉ, số BHYT, nhóm máu, dị ứng, bệnh mạn tính). **Không** bắt buộc có tài khoản. Có `UNIQUE` gợi ý (`phone_number`, `date_of_birth`, `full_name`) để lễ tân tìm trùng.
- **`account_patients`** (`user_id`, `patient_id`, `relationship`, `UNIQUE (user_id, relationship='SELF')`): tài khoản nào quản lý hồ sơ nào. Thay phần "chủ + quan hệ" đang nhét trong `patient_profiles`.
- `patient_profiles` → `patients` + `account_patients` (di chuyển dữ liệu 1-1). Vãng lai tạo `patients` mới (hoặc chọn người đã có) rồi mới tạo lượt khám.

### 3.3 Lịch trực và đặt lịch (giải quyết L4, L5)
- **`time_slots`**: `id`, `code`, `start_time TIME`, `end_time TIME`, `shift ENUM`, `CHECK (start_time < end_time)`. Thay mã T1–T8 + JSON.
- **`appointment_slots`** (thay `schedules`): `doctor_id`, `work_date`, `time_slot_id`, `capacity`, `room_id`, `is_closed`. **Không có cột đếm**; số đã đặt = số `appointments` đang giữ chỗ trong slot (tính khi cần, kiểm khi đặt trong cùng giao dịch có khoá dòng slot).
- **`appointments`** (thay `bookings`): `code` (mã vé 8 ký tự), `patient_id`, `booked_by_user_id`, `slot_id`, `status ENUM('HELD','CONFIRMED','FULFILLED','CANCELLED','EXPIRED','NO_SHOW')`, `symptoms`, token xác nhận, `hold_expires_at`, `cancel_reason`. Cột sinh `holds_slot` thay cho `holder_flag` (HELD/CONFIRMED/FULFILLED giữ chỗ). Chỉ mô tả **vòng đời đặt lịch**.

### 3.4 Lượt khám và hàng đợi (giải quyết L2, L6)
`visits` (thay `queue_tickets`, đổi tên và bổ sung):

```sql
CREATE TABLE visits (
  id, patient_id NOT NULL → patients,
  appointment_id NULL UNIQUE → appointments,            -- NULL = vãng lai
  doctor_id, room_id, visit_date, shift, seq, display_no,
  source ENUM('APPOINTMENT','WALK_IN'),
  status ENUM('WAITING','CALLED','IN_PROGRESS','COMPLETED','NO_SHOW','CANCELLED'),
  priority ENUM('NORMAL','PRIORITY','EMERGENCY'),
  priority_reason_code NULL → priority_reasons,          -- ELDERLY, CHILD, PREGNANT, DISABLED, CRITICAL...
  triaged_by NULL → users, triaged_at NULL, triage_note,
  checked_in_by NULL → users, check_in_at, sort_at, started_at, finished_at, postponed_count,
  CHECK (source='WALK_IN' OR appointment_id IS NOT NULL)
);
```
- **`visit_calls`** (`visit_id`, `called_at`, `called_by`, `channel`): lịch sử gọi số, thay `call_count`/`called_at` (số lần gọi = `COUNT(*)`).
- **`priority_reasons`** (mã, tên, tự động theo tuổi hay do người phân loại xác nhận): thay ENUM `ELDERLY`; lý do khẩn cấp và người xác nhận nằm trên chính lượt khám, không chỉ trong JSON sự kiện.
- **`queue_counters`** (`room_id`, `visit_date`, `shift`, `last_seq`): cấp số thứ tự bằng một câu `UPDATE ... last_seq = last_seq + 1`, thay cho việc khoá dòng phòng rồi tính `MAX(seq)`.
- `queue_events`, `ai_predictions` giữ, đổi khoá ngoại sang `visits`.

### 3.5 Khám xong và thanh toán (giải quyết L3, L7)
- **`encounters`** (thay `medical_records`): `visit_id UNIQUE NOT NULL`, chẩn đoán, ghi chú, tài liệu; đơn thuốc ở bảng riêng.
- **`prescription_items`** (`encounter_id`, `medicine_id`, `quantity`, `unit_price`, `dosage`, `instruction`).
- **`invoices`**: `visit_id UNIQUE NOT NULL`, `status ENUM('UNPAID','PAID','VOID')`, `total`, `issued_at`.
- **`invoice_items`** (`invoice_id`, `kind ENUM('EXAM','MEDICINE','TEST','OTHER')`, `description`, `quantity`, `unit_price`): tiền khám và tiền thuốc là các dòng thật, không phải JSON.
- **`payments`** (`invoice_id`, `method`, `amount`, `paid_at`, `cashier_id`, `gateway_ref UNIQUE`): giao dịch thật; một hoá đơn có thể thanh toán nhiều lần (đặt cọc, thanh toán một phần) nếu cần.
- **Hoàn thành lượt khám tạo hoá đơn `UNPAID` tự động** với dòng tiền khám (giá của bác sĩ), bác sĩ thêm dòng thuốc từ đơn. Điều này loại bỏ bước S2→S3 tách rời và việc thu ngân phải đoán ai chưa lập hoá đơn.

### 3.6 Sơ đồ quan hệ đích

```mermaid
erDiagram
  users ||--o{ account_patients : "quản lý"
  patients ||--o{ account_patients : ""
  patients ||--o{ appointments : "được đặt"
  appointment_slots ||--o{ appointments : "chứa"
  time_slots ||--o{ appointment_slots : ""
  users ||--o{ appointment_slots : "bác sĩ"
  rooms ||--o{ appointment_slots : ""
  appointments |o--o| visits : "sinh ra"
  patients ||--o{ visits : "khám"
  rooms ||--o{ visits : ""
  users ||--o{ visits : "bác sĩ"
  visits ||--o{ visit_calls : ""
  visits ||--o{ queue_events : ""
  visits ||--o| encounters : ""
  encounters ||--o{ prescription_items : ""
  medicines ||--o{ prescription_items : ""
  visits ||--o| invoices : ""
  invoices ||--o{ invoice_items : ""
  invoices ||--o{ payments : ""
  priority_reasons ||--o{ visits : ""
```

### 3.7 Máy trạng thái (mỗi vòng đời một máy)

```
Lịch hẹn : HELD ──xác nhận──► CONFIRMED ──đến khám──► FULFILLED
              └─hết hạn─► EXPIRED     └─huỷ─► CANCELLED     └─vắng 2 lần─► NO_SHOW
Lượt khám: (đăng ký/check-in) ► WAITING ─gọi─► CALLED ─bắt đầu─► IN_PROGRESS ─xong─► COMPLETED ──► tự tạo hoá đơn UNPAID
                                  │  ▲           └─vắng 3 lần gọi─► NO_SHOW (lần 1 xếp lại cuối hàng)
                                  └─dời lượt─┘   └─huỷ─► CANCELLED
Hoá đơn  : UNPAID ──thu đủ──► PAID        UNPAID ──huỷ──► VOID
```
Chuyển `lịch hẹn → FULFILLED` xảy ra **cùng giao dịch** với việc tạo lượt khám; `lượt khám → COMPLETED` và tạo hoá đơn cũng cùng một giao dịch. Không còn hai nơi cùng ghi "đã khám xong".

### 3.8 Bảng ánh xạ cũ → mới

| Cũ | Mới | Ghi chú di chuyển |
|---|---|---|
| `patient_profiles` | `patients` + `account_patients` | tách đôi 1-1 |
| `queue_tickets.walk_in_name/phone` | `patients` (mới) | tạo mỗi vé vãng lai một bệnh nhân; gộp theo (SĐT, họ tên) nếu trùng |
| `schedules` | `appointment_slots` + `time_slots` | bỏ `current_patients`, tính lại |
| `bookings` S1/S2/S4 | `appointments` HELD/CONFIRMED/CANCELLED | |
| `bookings` S3/S5/S6 | `appointments` FULFILLED + `visits` COMPLETED + `invoices` | dựng lượt khám/hoá đơn lịch sử từ `medical_records` + `payments` |
| `queue_tickets` | `visits` | thêm `patient_id`, `appointment_id`; `call_count` → `visit_calls` (sinh số dòng tương ứng, thời gian xấp xỉ) |
| `payments` (+ `queue_ticket_id`) | `invoices` + `invoice_items` + `payments` | `description` JSON → dòng hoá đơn; đã `paid_at` → hoá đơn `PAID` |
| `medical_records.description` | `encounters` + `prescription_items` | parse JSON đơn thuốc |
| `clinics*` | `facility` | giữ đúng 1 dòng |

## 4. Kế hoạch chuyển đổi (mô hình mở rộng–thu hẹp, từng pha mergeable)

Mỗi pha = **một PR backend + một PR frontend**, có: migration (có `down`), bước đổ dữ liệu, sửa code, bộ kiểm tra đối chiếu dữ liệu (số dòng, tổng tiền, không mồ côi), và **cổng xanh**: `npm test` có DB + E2E API + E2E trình duyệt đạt như trước. **Trước mỗi pha: sao lưu CSDL** (`mysqldump`) và gắn thẻ git. Không chạy song song hai mô hình (không ghi kép): mỗi pha chuyển hẳn một mảng.

| Pha | Nội dung | Phụ thuộc | Ước lượng* | Rủi ro chính |
|---|---|---|---|---|
| 0 | Gắn thẻ `v1-demo` ở cả hai repo; chụp dữ liệu demo; thêm test đặc tả (characterization) cho các đường chưa có test (đặt lịch qua HTTP, thu ngân luồng cũ) | – | 1 ngày | luồng đặt lịch/thanh toán cũ ít test |
| 1 | `patients` + `account_patients` (tách `patient_profiles`), vãng lai tạo bệnh nhân; màn hình lễ tân tìm/chọn bệnh nhân | 0 | 2 ngày | trùng bệnh nhân; bệnh nhân đặt hộ |
| 2 | `time_slots` + `appointment_slots`, bỏ cột đếm, kiểm chỗ trống trong giao dịch | 0 | 1,5 ngày | đua nhau đặt cùng slot (đã có test đồng thời) |
| 3 | `appointments` (mã trạng thái chữ thay S1–S6) | 0 (tạm giữ khoá slot cũ) | 1,5 ngày | email xác nhận, giữ chỗ, nhắc hẹn dùng mã cũ |
| 4 | `visits` + `visit_calls` + `queue_counters` + `priority_reasons` (đổi tên `queue_tickets`) | 1, 3 | 3 ngày | **lõi hàng đợi**, socket, ETA, AI, TV, 5 màn hình |
| 5 | `encounters` + `prescription_items` + `invoices`/`invoice_items`/`payments`; tự tạo hoá đơn khi hoàn thành; thu ngân hợp nhất (một màn hình cho cả hai nguồn) | 4 | 3 ngày | PayOS/webhook, PDF đơn thuốc, email |
| 6 | `facility` + `app_settings`; bỏ `clinic_id`; xoá `legacy*`; dọn API | 1–5 | 1,5 ngày | trang giới thiệu/đặt lịch cũ của bệnh nhân |
| 7 | Cập nhật UML, tài liệu CSDL, dữ liệu demo, E2E; đo lại tải | 1–6 | 1 ngày | – |

\*Ước lượng cho một người làm cùng trợ lý AI, **không gồm** thời gian thử trên thiết bị thật và báo cáo; **tổng khoảng 14,5 ngày làm việc**, dao động mạnh ở pha 4–5.

## 5. Mốc 20/12 và phương án dự phòng

- Còn 19 ngày lịch; trừ thời gian viết báo cáo/slide (bạn đã nói làm sau) và thử thiết bị thật, **thời gian dư cho thiết kế lại gần như bằng đúng ước lượng** → rủi ro cao.
- **Cổng quyết định bắt buộc: hết ngày 10/12.** Nếu các pha 1–5 chưa xanh toàn bộ, **dừng và bảo vệ bằng `v1-demo`**; phần đã xong vẫn là bằng chứng ("thiết kế v3 + các pha đã di chuyển").
- Pha nào đã merge phải để hệ thống ở **trạng thái chạy được và demo được**; không có pha "dở dang" trên `main`.
- Thứ tự ưu tiên nếu thiếu thời gian: **pha 1 (bệnh nhân) → pha 4+5 (lượt khám + hoá đơn)** là phần hiệu quả nhất; pha 2, 3, 6 có thể hoãn mà không mâu thuẫn mô hình đích.

## 6. Quyết định đã chốt (01/12/2026)

Chủ dự án uỷ quyền chọn phương án tốt nhất cho hệ thống; các quyết định dưới đây được thực hiện:

1. **Mô hình đích ở mục 3 được duyệt nguyên văn:** `visits` thay `queue_tickets`; hoá đơn tự tạo khi hoàn thành lượt khám; bỏ đa cơ sở (một "phòng khám đa khoa").
2. **Phạm vi: cả lõi lẫn luồng bệnh nhân** — khám, hàng đợi, thanh toán **và** đặt lịch/xem lịch sử (vì `appointments` là một phần của lõi).
3. **Cổng quyết định 10/12/2026** và phương án dự phòng: thẻ `v1-demo` đã được đẩy ở cả hai repo (backend `0d03c9d`, frontend `332d7fb`). Nếu sau 10/12 các pha 1–5 chưa xanh toàn bộ → dừng, bảo vệ bằng `v1-demo`.
4. **Được đổi tên bảng/cột (breaking) và sửa các trang bệnh nhân cũ**; lớp tương thích `legacy*` bị bỏ ở pha 6 (trong lúc làm, từng pha giữ cho giao diện chạy được).

Thứ tự thực hiện: **0 → 1 → 3 → 4 → 5 → 2 → 6 → 7**. Pha 3 (lịch hẹn) làm *trước* pha 2 (slot) để pha 4 (lượt khám, giá trị lớn nhất) có sẵn `appointments` làm khoá ngoại; trong lúc đó `appointments` tạm giữ khoá slot cũ (`doctor_id, work_date, time_code`) và pha 2 đổi sang `slot_id`. Pha 2 và 6 là phần có thể hoãn khi thiếu thời gian mà không mâu thuẫn mô hình đích.

## 7. Nhật ký thực hiện

### Pha 0 — lưới an toàn (XONG 01/12)
- Thẻ `v1-demo` ở backend và frontend (đã đẩy).
- `scripts/db-backup.js`: sao lưu/khôi phục CSDL Docker (`npm run db:backup`); đã thử khôi phục sang CSDL thử, số dòng khớp. Mặc định lưu ngoài repo (`../backups`); từ chối ghi đè CSDL đang dùng nếu thiếu `--yes`.
- `scripts/verify-data.js`: chụp/so **chỉ số nghiệp vụ** (không theo tên bảng) trước/sau mỗi pha; có bất biến phải bằng 0 (vượt chỗ, trùng số thứ tự).
- `scripts/legacy-fixture.js`: dữ liệu mẫu *đủ mọi trường hợp* (13 lịch hẹn, 16 vé, 5 bệnh án, 9 hoá đơn…), gồm các ca biên của luồng cũ: S3 không có bệnh án (L10), S3 không có cả hoá đơn, S5 không bệnh án, đơn thuốc thiếu mã thuốc, tài khoản không có hồ sơ bệnh nhân, giữ chỗ quá hạn, người vãng lai trùng tên/SĐT, vãng lai đã/chưa thu. Chỉ chạy trên CSDL có tên kết thúc `_fixture`.
- `tests/legacy.flow.test.js`: 4 test đặc tả hành vi luồng cũ (S3→S6, thu ngân S6→S5 giữ nguyên tiền khám/thuốc, ai thấy gì ở màn bác sĩ/thu ngân kể cả hình dạng `totalPrice` chuỗi, danh sách lịch của bệnh nhân). Các pha sau phải tái hiện đúng kết quả này (hoặc đổi có chủ đích và ghi ở đây).

### Pha 1 — bệnh nhân tách khỏi tài khoản (XONG 01/12)
- **Migration `20261205000000-patients-split`** (hoàn tác được): `patient_profiles` → `patients` + `account_patients`. **Giữ nguyên id** (`patients.id` = id hồ sơ cũ) nên chỉ phải đổi 3 khoá ngoại (`bookings`, `medical_records`, `queue_tickets`), không đổi dữ liệu. Người vãng lai gom theo (họ tên, SĐT): mỗi người một `patients`, mọi vé vãng lai đều gắn một bệnh nhân.
- **Diễn tập trên dữ liệu mẫu** (`backups/fixture-v2.sql`): up → 15/15 chỉ số khớp; down → khớp; up lại → khớp. "Nguyễn Văn A 0911000111" (2 lượt, hai ngày) gộp thành 1 người; cùng tên khác SĐT và không SĐT tách riêng. Trên CSDL demo thật: trước/sau di chuyển 17/17 chỉ số khớp (so với bản sao lưu `clinic_queue-20261201-132508.sql`).
- **Code:** models `Patient`, `AccountPatient` (thay `PatientProfile`); đặt lịch tạo `patients` + liên kết SELF; vãng lai tạo/dùng lại bệnh nhân (trùng họ tên không phân biệt hoa thường + SĐT; không SĐT thì luôn tạo mới); `patientId` để chọn lại người đã khám; ngày sinh (không bắt buộc) cho ưu tiên tự động ≥65/≤6 tuổi; `GET /api/queue/patients/search` (quyền đăng ký vãng lai, tối đa 10, chặn ký tự đại diện, kèm số lần khám/lần gần nhất); vé trả thêm `patientId`.
- **Giao diện lễ tân:** ô "Bệnh nhân đã khám trước?" tìm theo tên/SĐT, chọn → "Tái khám" (khoá họ tên/SĐT/ngày sinh), bỏ chọn được; ô ngày sinh.
- **Quyền riêng tư:** tìm bệnh nhân chỉ dành cho người có quyền đăng ký vãng lai (lễ tân); điều dưỡng, bệnh nhân bị 403.
- **Test:** 122/122 có DB (117 + 5 mới: vãng lai là người thật, tái khám bằng patientId, ngày sinh → ưu tiên, tìm kiếm, liên kết SELF); E2E API 114 đạt, trình duyệt 70 đạt, 0 lỗi. Test/script dùng `dropOrphanPatients` để dọn bệnh nhân vãng lai do test tạo.
- **Cố ý để lại cho pha sau:** cột vẫn tên `patient_profile_id` (đổi thành `patient_id` ở pha 3–4 khi đổi tên `bookings`/`queue_tickets`); `walk_in_name/phone` trên vé vẫn được ghi song song (bỏ ở pha 4). `scripts/legacy-fixture.js` chỉ chạy trên schema v2; các pha sau dùng dump `fixture-v2.sql` rồi cho migration chạy lên.

### Pha 3 — lịch hẹn theo vòng đời riêng (XONG 01/12)
Làm hai bước, mỗi bước xanh toàn bộ rồi mới sang bước sau (commit riêng).

**3a — trạng thái** (migration `20261206000000-appointment-status`, hoàn tác được):
- `status_code` S1–S6 → `status` ENUM(HELD, CONFIRMED, FULFILLED, CANCELLED, EXPIRED, NO_SHOW) + `billing_stage` ENUM(NONE, EXAMINED, UNPAID, PAID). Ánh xạ: S1→HELD · S2→CONFIRMED · S3→FULFILLED/EXAMINED · S6→FULFILLED/UNPAID · S5→FULFILLED/PAID · S4→CANCELLED, trừ lý do `HOLD_EXPIRED`→EXPIRED và `NO_SHOW`→NO_SHOW (nên hết hạn giữ chỗ và vắng mặt giờ phân biệt được với huỷ). Cột sinh `holder_flag` → `holds_slot`; khoá "một bệnh nhân không giữ hai lịch cùng khung giờ" giữ ý nghĩa.
- `billing_stage` là **cột tạm** của luồng thu tiền cũ (bác sĩ lập đơn → thu ngân) để luồng đó chạy nguyên logic; pha 5 chuyển sang hoá đơn rồi **bỏ cột này**. `src/utils/appointmentStatus.js` có `legacyWhere/legacyUpdate/legacyCodeOf` và thuộc tính ảo `statusId` / `statusDataPatient` trên model để API và code cũ vẫn đọc/ghi mã S — **bỏ ở pha 5–6** cùng lớp `legacy*`.
- API hàng đợi trả `booking.status` mới (CONFIRMED…) và `billingStage`; bảng bác sĩ ở frontend đọc `CONFIRMED`.

**3b — đổi tên** (migration `20261207000000-appointments-rename`, hoàn tác được): `bookings` → `appointments`; `patient_id` → `booked_by_user_id` (tài khoản đặt lịch); `patient_profile_id` → `patient_id` (người được khám); đổi tên 8 chỉ mục và 3 khoá ngoại (`fk_appointments_*`). Model `Booking` → `Appointment`; trong code `patientId` của lịch hẹn **đổi nghĩa** từ "tài khoản" sang "người bệnh" (tài khoản là `bookedByUserId`) — làm theo hai bước (đổi tên thuộc tính bằng ánh xạ `field` trước khi đổi cột) để test bắt lỗi ngữ nghĩa. API cũ giữ nguyên hình dạng nhờ `bookingOf`: `patientId` = tài khoản đặt lịch, `patientProfileId` = người được khám (test đặc tả `legacy.flow` ghim hợp đồng này).
- **Cố ý chưa đổi:** cột `booking_id` của `queue_tickets` (→ `visits.appointment_id`, pha 4), `medical_records`, `payments` (→ `encounters`, `invoices`, pha 5) vì chúng sắp bị thay; khoá slot vẫn là (`doctor_id, work_date, time_code`) cho đến pha 2 (→ `slot_id`).

**Diễn tập & kiểm chứng**
- Dữ liệu mẫu `fixture-v2` chạy lên 1 → 3a → 3b: 19/19 chỉ số khớp ở mỗi bước (kể cả `appointments_by_billing_stage` và `appointments_closed_reason`); hoàn tác 3b, 3b+3a rồi chạy lại đều khớp. Ca EXPIRED (không có trong dữ liệu mẫu gốc) được thử riêng bằng cách đặt `HOLD_EXPIRED` rồi chạy lên.
- CSDL demo thật: sao lưu trước mỗi bước, 19/19 chỉ số khớp ngay sau di chuyển.
- `RUN_DB_TESTS=1 npm test`: 122/122 sau 3a và sau 3b. E2E API 119 đạt, trình duyệt 70 đạt, 0 lỗi, 0 mục bỏ qua.
- Lưu ý: `scripts/smoke-doctor.js` (chạy tay) hỏng ở bước đọc "bác sĩ nổi bật" (dữ liệu demo không có thông tin hiển thị cho hàm đó) — không liên quan pha này; luồng S2→S3→S6→S5 và webhook đã có test riêng (`legacy.flow`, `payment.security`).
- Bài học quy trình: không thử hoàn tác bằng *bản sửa* của migration trên CSDL đã lên bằng bản cũ (DDL của MySQL không nằm trong giao dịch → trạng thái lửng); luôn khôi phục dump sạch rồi chạy lại cả chu trình.

### Pha 4 — lượt khám thay vé hàng đợi (XONG 01/12)
Hai bước, mỗi bước xanh toàn bộ rồi mới sang bước sau (commit riêng).

**4a — cấu trúc** (migration `20261208000000-visits-structure`, hoàn tác được): `priority_reasons` (cao tuổi, trẻ nhỏ, thai phụ, khuyết tật, khác, cấp cứu); `visit_calls` (**lịch sử gọi số**: ai gọi lúc nào; nạp từ sự kiện CALL, giữ nguyên thời điểm và người gọi); `queue_counters` (**bộ đếm số thứ tự** theo phòng/ngày/ca, cấp số bằng một câu `INSERT … ON DUPLICATE KEY UPDATE` thay cho khoá dòng phòng + `MAX(seq)`; vé huỷ không làm lùi bộ đếm); vé thêm `priority_reason_code`, `triaged_by/at/note` (người phân loại cấp cứu và ghi chú, lấy từ sự kiện EMERGENCY), `checked_in_by`; **bệnh nhân bắt buộc** (khoá ngoại RESTRICT; lịch hẹn cũ chưa có người bệnh được tạo hồ sơ SELF từ tài khoản đặt lịch); `CHECK`: ưu tiên khác NORMAL ⇔ có lý do. `call_count`/`called_at` giữ làm "chuỗi gọi hiện tại" (đặt lại khi vắng mặt/chuyển phòng); `visit_calls` là nhật ký đầy đủ và luôn bằng số sự kiện CALL.

**4b — đổi tên và giá trị** (migration `20261209000000-visits-rename`, hoàn tác được): `queue_tickets` → `visits`; `ticket_date` → `visit_date`, `booking_id` → `appointment_id`, `patient_profile_id` → `patient_id` (cũng ở `queue_events`/`ai_predictions`: `ticket_id` → `visit_id`); `status` DONE → COMPLETED (bỏ BOOKED/CHECKED_IN/POSTPONED chưa từng dùng; migration dừng nếu còn dữ liệu ở các trạng thái đó), `source` BOOKED → APPOINTMENT, `priority` ELDERLY → PRIORITY; **bỏ `walk_in_name/phone`** (đã ở `patients` từ pha 1); `CHECK` nguồn ↔ lịch hẹn (WALK_IN không có `appointment_id`, APPOINTMENT bắt buộc có) thay cho `chk_queue_identity`; đổi tên chỉ mục và khoá ngoại. Model `QueueTicket` → `Visit`.
- **Cố ý giữ:** từ vựng "ticket" ở tầng JS/API/socket (`ticketId`, `QUEUE_TICKET_UPDATED`, `ticketDate`, `bookingId`, `patientProfileId`) — là số thứ tự của lượt khám, đổi hàng loạt không thêm giá trị mà làm rủi ro; chúng ánh xạ sang cột mới bằng `field`. `payments.queue_ticket_id` giữ đến pha 5 (hoá đơn). API hàng đợi đổi giá trị (COMPLETED, PRIORITY, APPOINTMENT) và trả thêm `priorityReason`; giao diện lễ tân/phân loại cập nhật theo.

**Diễn tập & kiểm chứng**
- Dữ liệu mẫu (`fixture-v2`): 4a → 25/25 chỉ số, riêng `patients` và `patients_with_account` +1 **đúng kỳ vọng** (tài khoản `fx-p6` có lịch hẹn nhưng chưa có hồ sơ → tạo hồ sơ SELF; `down` không xoá hồ sơ đã tạo); các bất biến (`counters_behind`, `visits_without_patient`, `priority_without_reason`, `emergency_without_triage`) = 0; `calls_logged` khớp. 4b: 26/26 khớp, hoàn tác và chạy lại đều khớp (kể cả `visits_by_priority`: ELDERLY→PRIORITY).
- Trong lúc làm phát hiện và sửa **lỗi ở chính migration**: MySQL không cho `NOT NULL` khi khoá ngoại còn `ON DELETE SET NULL`, và không cho `CHECK` dùng cột có khoá ngoại `ON UPDATE CASCADE`; `down` của 4b ban đầu quên dựng lại khoá ngoại bảng con. Mỗi lần sửa đều khôi phục dump sạch rồi chạy lại cả chu trình.
- CSDL demo thật: sao lưu trước mỗi bước, mọi chỉ số khớp ngay sau di chuyển.
- `RUN_DB_TESTS=1 npm test`: 126/126 sau 4a và sau 4b (+5 test mới: lịch sử gọi số, bộ đếm, lý do ưu tiên, check-in lịch hẹn cũ, ràng buộc CSDL của `visits`). E2E API 120 đạt, trình duyệt 70 đạt, 0 lỗi, 0 mục bỏ qua.

### Pha 5a — hoá đơn và thanh toán gắn với lượt khám (XONG 02/12)
Migration `20261210000000-invoices` (hoàn tác được). Pha 5b (đơn thuốc có cấu trúc, `encounters`) làm sau.

**Thay đổi mô hình:** `invoices` (mỗi lượt khám tối đa một hoá đơn, UNPAID/PAID/VOID, tổng = tổng các dòng), `invoice_items` (EXAM/MEDICINE/TEST/OTHER, `line_total` là cột sinh), `payments` mới = **giao dịch** (phương thức, số tiền, thời điểm, thu ngân, `gateway_ref` UNIQUE chống xử lý trùng webhook). Bảng `payments` cũ đổi tên `legacy_payments` (lưu trữ, bỏ ở pha 6). Bỏ `appointments.billing_stage`: trạng thái thu tiền chỉ còn ở hoá đơn. Dữ liệu cũ được đổ sang: hoá đơn có đơn thuốc → dòng thuốc theo JSON đơn, tiền khám = tổng − tiền thuốc (tổng giữ nguyên từng đồng); lịch hẹn đã thanh toán nhưng chưa có lượt khám → tạo lượt khám lịch sử COMPLETED.

**Thay đổi hành vi (lệch so với bản thiết kế gốc, có chủ đích):**
- Hoàn thành lượt khám **tự lập hoá đơn** UNPAID (tiền khám theo giá bác sĩ) và đặt lịch hẹn FULFILLED trong cùng giao dịch. (Bản gốc ghi FULFILLED ở check-in; để lịch hẹn chỉ "xong" khi thật sự khám xong nên đặt ở lúc hoàn thành.)
- Thu ngân thu **theo hoá đơn** cho cả lượt khám đặt lịch lẫn vãng lai (API mới `GET /api/billing/invoices`, `POST /api/billing/invoices/:id/pay`; API vãng lai cũ giữ nguyên hợp đồng). Số tiền người dùng/cổng gửi không được tin: tại quầy luôn thu đúng tổng hoá đơn; cổng phải trả ≥ tổng.
- PayOS: nội dung chuyển khoản mới `INV<mã hoá đơn>` (link cũ `BOOKING<id>` vẫn được webhook nhận).
- Bước "gửi hoá đơn sang thu ngân" của luồng bác sĩ cũ không còn việc để làm (hoá đơn có từ lúc hoàn thành); endpoint còn lại chỉ để giao diện cũ không lỗi. `sendRemedyService` nay yêu cầu lượt khám đang khám/đã xong.
- Lớp API tương thích giữ hình dạng cũ: `statusId` S2/S3, S5/S6 suy ra từ hoá đơn, `bookingData` với `totalPrice` dạng chuỗi và trường sai chính tả `totalPrire`.

**Diễn tập & kiểm chứng**
- Dữ liệu mẫu: lên/xuống/lên và ca lượt khám lịch sử đều khớp; lỗi đã gặp và sửa: tên `CHECK` là **toàn cục** trong MySQL (`chk_payments_amount` trùng bảng `legacy_payments`) → đặt `chk_payment_tx_amount`.
- CSDL demo thật: sao lưu trước, **29/29 chỉ số khớp** sau di chuyển (gồm `invoiced_amount`, `paid_amount`, `appointments_by_payment_state`, các bất biến tiền).
- Test: `RUN_DB_TESTS=1 npm test` 129/129 (viết lại `legacy.flow`, `payment.security`, phần thu tiền của `queue.engine`; thêm test tự lập hoá đơn, webhook theo `INV`). E2E API 120 đạt, trình duyệt 70 đạt, 0 lỗi (2 dòng log console 404/400 của trang lễ tân/bệnh nhân, không làm hỏng kiểm tra nào).
- **Đính chính:** ở nhật ký pha 4 ghi "4b: 26/26 khớp". Khi làm pha 5a phát hiện `verify-data.js` từng **bỏ qua âm thầm** các chỉ số không tính được ở schema hiện tại (kiểm chứng rỗng). Đã sửa (thiếu chỉ số = lỗi) và chạy lại pha 4b trên dữ liệu mẫu: 29/29 khớp thật. Kết luận pha 4 không đổi nhưng con số 26/26 lúc đó chưa được kiểm chứng đúng nghĩa.
- Bài học: hoá đơn tham chiếu lượt khám kiểu RESTRICT nên mọi bước dọn dữ liệu (test, `demo-reset`) phải xoá giao dịch → dòng → hoá đơn trước lượt khám (`devPurge.dropInvoicesOfVisits`). Lưu ý đã chạy nhầm lệnh migrate vào CSDL diễn tập `webhealthcare_v2` (cổng 3306, mặc định của `.env`) thay vì demo `clinic_queue` (cổng 3307): vô hại vì đó là CSDL dùng để diễn tập; sau đó chạy lại đúng CSDL demo.
- `scripts/legacy-fixture.js` (sinh dữ liệu mẫu v2) và `scripts/smoke-doctor.js` (chạy tay) vẫn dùng mô hình cũ, không cập nhật (đã hỏng từ trước pha này).

### Pha 5b — bệnh án có cấu trúc (XONG 02/12)
Migration `20261211000000-encounters` (hoàn tác được).

**Mô hình:** `encounters` (mỗi lượt khám tối đa một bệnh án: chẩn đoán, khám lâm sàng, khám chi tiết, kết luận, lời dặn, dị ứng, PDF đơn thuốc) và `prescription_items` (tên, số lượng, đơn giá, liều dùng, cách dùng; `medicine_id` tham chiếu danh mục khi có, tên luôn được chụp lại). `medical_records` đổi tên `legacy_medical_records` (lưu trữ, bỏ ở pha 6). Mô tả JSON không còn là nguồn dữ liệu.

**Di chuyển dữ liệu:** bệnh án gắn lịch hẹn → gắn lượt khám của lịch hẹn đó (chưa có thì tạo lượt khám lịch sử COMPLETED như pha 5a); đơn thuốc trong JSON → từng dòng. Bệnh án **không gắn lịch hẹn nào** (lịch hẹn đã bị xoá) không có lượt khám để gắn nên ở lại `legacy_medical_records`; API lịch sử khám vẫn trả chúng. JSON hỏng được bỏ qua phần đơn thuốc nhưng không làm hỏng việc di chuyển.

**Hành vi:**
- Hoàn thành ca khám nhận thêm `encounter` { exam, prescription, examFee }: bệnh án, dòng thuốc và hoá đơn (tiền khám + tiền thuốc) ghi **cùng một giao dịch**; dữ liệu sai thì không ghi gì và ca vẫn đang khám. Màn bác sĩ có hộp thoại "Hoàn thành ca khám" (chẩn đoán, đơn thuốc nhiều dòng, tiền khám tuỳ chọn).
- Luồng kê đơn cũ (`sendRemedyService`) lưu bệnh án có cấu trúc ngay, đồng bộ; job PDF/email chỉ gắn thêm tài liệu và không ghi đè PDF đã có khi tạo PDF lỗi.
- `getPatientHistory` giữ nguyên hình dạng cũ (mô tả JSON dựng lại từ cột + dòng thuốc, `files` = PDF).
- Hộp thoại mới **không** tạo PDF/email đơn thuốc (chỉ luồng kê đơn cũ ở Quản lý bệnh nhân làm việc đó) — để pha sau nếu cần.

**Diễn tập & kiểm chứng**
- Dữ liệu mẫu `fixture-v2` (5 bệnh án thật, 563.000đ thuốc) chạy qua toàn bộ migration; rồi thêm ca biên: 2 bệnh án của lịch hẹn chưa có lượt khám, 1 bệnh án mồ côi, 1 JSON hỏng. Lên/xuống/lên: `medical_records` 9, `prescription_lines` 8, `prescription_amount` 593.000 khớp ở mọi bước; chỉ `visits_*` tăng đúng **+2 lượt khám lịch sử** như thiết kế. Lỗi tìm được nhờ ca biên: `down` dựng lại `medical_records` thiếu DEFAULT thời gian (đã sửa).
- Lần diễn tập đầu trên `webhealthcare_v2` hoá ra **rỗng** (kiểm chứng vô nghĩa) — đã làm lại trên CSDL nháp `fixture_5b` nạp từ `fixture-v2.sql`.
- CSDL demo thật chỉ có 0 bệnh án nên di chuyển ở đó chỉ chứng minh migration chạy được; độ đúng của dữ liệu dựa vào lần diễn tập trên dữ liệu mẫu. 31/31 chỉ số khớp.
- `RUN_DB_TESTS=1 npm test`: 130/131. Test duy nhất lỗi (`getHeatmap`, analytics) **phụ thuộc giờ trong ngày**, không do pha này: dữ liệu demo có lịch hẹn khung T2 hôm nay; khi khung đã bắt đầu mà chưa check-in, hệ thống cộng 3 phút "dự kiến đến" nên phòng trống không còn waitMin = 0. Hủy lịch demo hôm nay rồi chạy lại: 7/7 đạt. Cần sửa test cho độc lập với giờ (việc riêng).
- E2E API 120 đạt, trình duyệt 70 đạt (E2E trình duyệt nay đi qua hộp thoại hoàn thành ca khám).
- Test mới: hoàn thành kèm bệnh án (ghi cùng giao dịch, từ chối dữ liệu sai, lưu lại không trùng, giữ PDF, ràng buộc CSDL) và lịch sử khám (dạng cũ + bệnh án cũ không gắn lịch hẹn).

### Pha 2 — khung giờ có cấu trúc, slot không cột đếm (XONG 02/12)
Migration `20261212000000-slots` (hoàn tác được).

**Mô hình:** `time_slots` (T1..T8 với giờ bắt đầu/kết thúc kiểu `TIME`, ca, `CHECK start < end`; thay JSON `meta` trong `reference_codes`). `schedules` đổi tên `appointment_slots`: **bỏ `current_patients` và trạng thái `booked`** (suy ra từ số lịch hẹn đang giữ chỗ), `max_patients` → `capacity`, `closed` → `is_closed`, khung giờ tham chiếu `time_slots`. Seeder `reference-codes` đồng bộ `time_slots` cho CSDL tạo mới.

**Lệch có chủ đích so với bản thiết kế gốc (đã cân nhắc):**
- Không thêm `appointments.slot_id`: khoá ngoại ghép (`doctor_id, work_date, time_code`) đã bảo đảm toàn vẹn; khoá thay thế chỉ buộc sửa mọi chỗ tạo lịch hẹn mà không thêm bảo đảm nào.
- `time_slots` dùng chính **mã** (T1..T8) làm khoá thay vì `id` thay thế: mã ổn định và đã là từ vựng của API/khoá ngoại ở mọi nơi.

**Hành vi:** việc đặt lịch vẫn khoá dòng slot rồi đếm lịch hẹn giữ chỗ trong cùng giao dịch (không còn ghi lại bộ đếm). Slot **đã đóng nay thật sự không đặt được** (trước đây trạng thái `closed` chưa bao giờ được bookingService kiểm tra). API danh sách slot của bác sĩ vẫn trả `status`/`currentNumber`/`maxNumber` nhưng nay suy ra bằng một truy vấn đếm cho cả ngày (giao diện không đổi). Hệ quả tốt: hết hạn giữ chỗ làm slot trống ngay, không còn bộ đếm lệch.

**Diễn tập & kiểm chứng**
- Dữ liệu mẫu (178 slot, 6 slot đóng, 13 lịch hẹn giữ chỗ) lên/xuống/lên: 36/36 chỉ số khớp (`slots`, `slot_capacity`, `slots_closed`, `slot_holders`, `overbooked_slots`, `slots_without_time`). `down` dựng lại bộ đếm bằng cách đếm lại: tổng bộ đếm cũ trong dữ liệu mẫu là 18 nhưng đếm lại ra 11 — tức bộ đếm cũ **đã lệch** (đúng lỗi L4), không phải lỗi di chuyển.
- CSDL demo thật: sao lưu trước, 36/36 khớp.
- `RUN_DB_TESTS=1 npm test`: 132/132 sau khi sửa 2 test dùng cột đếm cũ (tình trạng slot nay kiểm qua `refreshSlot`) và thêm test slot đóng/mở. E2E API 120 đạt, trình duyệt 70 đạt.
- Lưu ý khi chạy E2E trình duyệt: mỗi lần chạy tiêu thụ lịch hẹn demo của `benhnhan2`; chạy lần hai liên tiếp mà không `demo-reset` thì một bước bị bỏ qua (không phải lỗi). Một lần chạy trình duyệt đầu tiên hết thời gian chờ ở bước heatmap của admin; chạy lại không tái hiện (thuộc loại không ổn định về thời gian của E2E, chưa tìm ra nguyên nhân).
- Phạm vi: không cần thay đổi frontend (API giữ nguyên hình dạng), nên pha này chỉ có PR backend.

### Pha 6a — cấu hình vận hành và dọn bảng lưu trữ (XONG 02/12)
Pha 6 trong kế hoạch gốc gồm ba việc khác nhau về rủi ro; tách ra và làm phần giá trị cao, rủi ro thấp trước:
- **6a (xong, mục này):** `app_settings` + màn quản trị cấu hình; bỏ `legacy_payments`.
- **6b (chưa làm):** `clinics`/`clinic_translations` → `facility` một dòng, bỏ `clinic_id` khỏi `rooms`/`doctor_profiles`. Chạm các trang giới thiệu/đặt lịch theo cơ sở của bệnh nhân (danh sách phòng khám, chi tiết phòng khám, `facilities`/`packages`) nên cần quyết định giao diện, không chỉ đổi CSDL.
- **6c (chưa làm):** bỏ lớp tương thích API (mã trạng thái S1–S6, `bookingData`, `legacy*`). Buộc sửa đồng bộ các màn bác sĩ/thu ngân/bệnh nhân và E2E; làm khi chốt giao diện.

**6a — mô hình & hành vi** (migration `20261213000000-app-settings`, hoàn tác được):
- `app_settings` (`key`, `value` JSON, `updated_by`, `updated_at`): mỗi dòng **ghi đè** một giá trị mặc định (mặc định lấy từ biến môi trường hoặc hằng số cũ); không có dòng = dùng mặc định. 11 tham số: tự đánh vắng, số lần gọi tối đa, số lần dời lượt, nhường khi dời, dời khi không có ai sau, ân hạn đến trễ, ưu tiên cao tuổi/trẻ nhỏ, mở cửa tự check-in, thời lượng khám mặc định, ngưỡng vàng/đỏ của bản đồ nhiệt.
- `CONFIG` của hàng đợi chuyển từ đối tượng đóng băng sang **đối tượng sống**: sửa xong có hiệu lực ngay trong tiến trình, các tiến trình khác nạp lại mỗi 30 giây; giá trị hỏng/ngoài khoảng trong CSDL bị bỏ qua (về mặc định) thay vì làm hỏng hệ thống. Cập nhật kiểm từng khoá (số nguyên, khoảng cho phép), kiểm chéo đỏ > vàng, tất cả hoặc không gì cả; ghi nhật ký `SETTINGS_UPDATE`.
- Quyền mới `settings:manage` (mặc định cho ADMIN), API `GET/PUT /api/settings`, màn `/system/settings` ("Cấu hình hàng đợi") trong menu quản trị.
- Bỏ bảng `legacy_payments` (lưu trữ hoá đơn cũ; pha 5a đã đổ sang `invoices` và đối chiếu): **`down` chỉ dựng lại cấu trúc rỗng**, dữ liệu cũ chỉ còn ở bản sao lưu trước pha 6. Giữ `legacy_medical_records` vì bệnh án cũ không gắn lịch hẹn không thể thành `encounters`.

**Kiểm chứng**
- Dữ liệu mẫu: lên/xuống/lên 36/36 chỉ số khớp (11 dòng `legacy_payments` ↔ 11 hoá đơn trước khi bỏ). CSDL demo thật: sao lưu trước, 36/36 khớp (2 dòng lưu trữ ↔ 4 hoá đơn).
- `RUN_DB_TESTS=1 npm test`: 136/136 (+4 test `settings`: danh sách, cập nhật/hoàn về mặc định/nạp lại, từ chối giá trị sai không ghi gì, cấu hình điều khiển hành vi thật — đổi ân hạn thì thứ tự xếp hàng đổi theo; sửa test ngưỡng nhiệt cho dùng `CONFIG` thay vì `process.env` đổi lúc chạy). E2E API 126 đạt, trình duyệt 74 đạt.

### Pha 7 — tài liệu, dữ liệu demo, đo lại tải (XONG 02/12)
Không đổi mô hình dữ liệu; chỉ đồng bộ tài liệu/công cụ với mã nguồn sau pha 6a.

- **`CSDL_V3.md`** (47 bảng, 69 khoá ngoại, 30 CHECK): **sinh tự động** từ `information_schema` bằng `npm run docs:db` (`scripts/gen-schema-doc.js`) nên không thể lệch migration; chạy lại sau mỗi migration. Gồm sơ đồ ER theo nhóm bảng (mọi FK thật), bảng cột/kiểu/mặc định, FK, UNIQUE, CHECK, danh sách migration.
- **`UML_V3.md`** (viết tay, Mermaid): ca sử dụng, 3 máy trạng thái (lịch hẹn, lượt khám, hoá đơn), 4 sơ đồ trình tự (đặt lịch chống trùng, check-in → khám → hoá đơn → thanh toán, dự đoán thời gian chờ, cấu hình), sơ đồ triển khai. Máy trạng thái lượt khám được đối chiếu với bảng `FROM` trong `queueRules.js` (vắng lần 1 xếp lại hàng, lần 2 mới NO_SHOW; dời lượt/khẩn cấp/chuyển/huỷ chỉ từ WAITING).
- **Lỗi tìm thấy khi dọn dữ liệu demo:** `seed-demo.js` đặt mã lịch hẹn `DEMO<id><khung giờ>` (không có ngày) mà cột `code` là UNIQUE → sang ngày mới, seed (kể cả seed tự chạy khi container khởi động) vỡ `uq_appointments_code must be unique` vì lịch demo hôm trước còn đó. Sửa: đổi mã lịch demo cũ thành `…_MMDD` trước khi tạo lịch mới (không xoá dữ liệu); bỏ thêm các giá trị mặc định thừa (`currentNumber`, `status`) còn sót từ trước pha 2.
- **Build cũ:** `build/` (không nằm trong git) còn sót tệp mô hình cũ sau nhiều lần đổi tên, làm `node build/server.js` đòi cột `users.group_id` không còn. `npm run build-src` không xoá tệp thừa; trước khi đo tải cần `rm -rf build`. (Docker build từ đầu nên không bị.)

**Đo lại tải** (`scripts/load-queue.js`, 150 bệnh nhân, 5 phòng, server riêng cổng 6990, CSDL demo, rate-limit tắt; kết quả JSON ở `backups/load-pha7.json`):

| Chỉ số | Kết quả |
|---|---|
| Chống overbooking (150 yêu cầu đồng thời / sức chứa 5) | 5 thành công, 145 hết chỗ, 0 lỗi, DB đúng 5 |
| Kết nối socket | 160/160, p95 679 ms |
| Check-in đồng thời 150 người | 150/150 OK, 0 trùng số, 14,9 lượt/giây |
| Phục vụ 150 ca (5 phòng song song) | 0 lỗi, 18,7 s |
| Gọi số → TV nhận sự kiện | p50 169 ms, p95 473 ms, p99 1387 ms |
| Gọi số → điện thoại bệnh nhân | p50 167 ms, p95 471 ms |
| Gọi số → ETA mới tới cuối hàng | p50 174 ms, p95 499 ms |
| DB sau chạy | 150 vé COMPLETED, 600 dòng nhật ký |

Đạt tiêu chí p95 < 1000 ms, 0 lỗi, 0 overbooking, 0 trùng số. **Cần nói rõ:** (1) độ trễ HTTP của bước *check-in* khi 150 người bấm **cùng một lúc** cao (p50 9,2 s, p95 9,8 s) nhiều khả năng do các yêu cầu xếp hàng chờ nhau (cấp số dưới khoá, ~15 lượt/giây; chưa đo để xác nhận nguyên nhân); đây là cú dồn tối đa không có thật ngoài đời (lượng check-in thực tế rải theo giờ hẹn) và chưa được tối ưu; (2) không có số đo trước các pha 1–6 được lưu lại nên **không so sánh hồi quy được**, đây là mốc để các thay đổi sau so với; (3) p99 ~1,4 s đến từ đuôi phân phối khi cả 5 phòng gọi số cùng lúc, chưa điều tra sâu.

**Kiểm chứng:** `RUN_DB_TESTS=1 npm test` 136/136; sau khi dựng lại image `api`/`web` từ `main` đã merge: E2E API 126 đạt, E2E trình duyệt 74 đạt (0 lỗi, 0 bỏ qua). Hai dòng log console của E2E trình duyệt đã truy ra: 404 từ `POST /api/queue/check-in` là phép thử **cố ý** "mã vé không tồn tại"; thông báo 400 phía bệnh nhân không xuất hiện ở lần chạy có ghi URL (không tái hiện được, chưa xác định).

**Còn tồn đọng:** `smoke:doctor`/`smoke:misc`/`smoke:content` (viết từ thời v1) lỗi vì cần dữ liệu nội dung mà CSDL demo không có (cẩm nang, phòng khám có giới thiệu, nhiều bác sĩ) — không phải hồi quy, đã được `npm test` + E2E thay thế; `scripts/legacy-fixture.js` chỉ chạy được trên schema trước pha 1 (dùng `backups/fixture-v2.sql`). Test `queue.analytics` (bản đồ nhiệt) phụ thuộc giờ trong ngày; 6b/6c chưa làm.

### Pha 6b — một bệnh viện (XONG 02/12)
Đóng nốt L9 ("đa cơ sở nửa vời") theo hướng đã chốt: hệ thống chỉ có **một bệnh viện**.

**Mô hình & hành vi** (migration `20261214000000-hospital`, hoàn tác được):
- `clinics` + `clinic_translations` → **`hospital_profile`** (đúng 1 dòng, `CHECK (id = 1)`) + `hospital_profile_translations` (vi/en). *Lệch tên so với §3.1 (`facility`):* bảng `facilities` đã tồn tại là danh bạ cơ sở y tế bên ngoài (có gói khám, module riêng) nên dùng tên khác để khỏi nhầm.
- Bỏ `rooms.clinic_id` và `doctor_profiles.clinic_id`; `rooms` đổi UNIQUE `(clinic_id, code)` → `UNIQUE (code)`.
- **Nếu CSDL cũ có nhiều phòng khám:** giữ phòng khám có nhiều phòng + bác sĩ nhất (hoà thì id nhỏ nhất) làm bệnh viện; mọi phòng khám cũ nằm nguyên trong `legacy_clinics`/`legacy_clinic_translations`, ánh xạ phòng/bác sĩ → phòng khám cũ và mã phòng gốc ở `legacy_clinic_links`. Mã phòng trùng giữa các cơ sở được thêm hậu tố `-<id cơ sở cũ>`. `down` dựng lại từ các bảng này (giữ id cũ, ghi nội dung bệnh viện hiện tại đè lên phòng khám đã giữ).
- API: `GET /api/hospital?lang=` (công khai: nội dung + danh sách bác sĩ; thiếu bản dịch thì dùng tiếng Việt) và `PUT /api/hospital` (`content:manage`; upsert một ngôn ngữ; ảnh/điện thoại không gửi thì giữ nguyên). **Bỏ** `/api/get-clinic`, `/api/get-detail-clinic-by-id`, `/api/create-new-clinic`. Các API hàng đợi không còn nhận/trả `clinicId` (đăng ký vãng lai tự phân phòng giờ cần `specialtyId`).
- `nameClinic`/`addressClinic` của bác sĩ (cột `doctor_profile_translations.clinic_name/clinic_address`) **được giữ** nhưng thành chữ ghi chú "nơi khám" riêng của bác sĩ, tuỳ chọn (trước đây bắt buộc). Chưa tự lấy tên/địa chỉ bệnh viện làm mặc định ở màn hình bệnh nhân: còn lại cho 6c.
- Giao diện: trang `/hospital` (giới thiệu + bác sĩ) thay `/detail-clinic/:id` (liên kết cũ chuyển về `/hospital`); thẻ ở trang chủ thành một thẻ bệnh viện; admin `/system/manage-hospital` ("Thông tin bệnh viện", vi/en) thay "Quản lý phòng khám"; `ManageDoctor` bỏ ô chọn phòng khám. Bỏ bảng ánh xạ cứng `FACILITY_CLINIC_MAP` (trỏ tới phòng khám id 3 và 7 vốn không có trong dữ liệu) ở trang khám tổng quát: bấm cơ sở sẽ mở cửa sổ thông tin cơ sở như các cơ sở khác.

**Kiểm chứng**
- Diễn tập trên CSDL thử **có 3 phòng khám** (id 1–3, 2 mã phòng trùng, 1 bác sĩ thuộc cơ sở 2, 1 phòng khám ngừng hoạt động): lên → 39/39 chỉ số khớp (thêm chỉ số `hospital_content`, `rooms_active`, `doctors_by_specialty`); xuống → khớp, `clinic_id` và mã phòng gốc khôi phục đúng từng dòng; lên lại → khớp. CSDL demo thật (1 phòng khám): sao lưu `clinic_queue-truoc-pha6b.sql`, 39/39 khớp.
- `RUN_DB_TESTS=1 npm test`: 139/139 (+3 test `hospital`: lưu/đọc/dự phòng ngôn ngữ/giữ ảnh, từ chối giá trị sai không ghi gì, ràng buộc CSDL). Một lần chạy toàn bộ có 1 test cạnh tranh đồng thời (`queue.perf`, ETA gộp) lỗi ngay sau khi container `api` vừa khởi động lại dùng chung CSDL; chạy lại 3 lần riêng + 1 lần toàn bộ đều đạt, chưa xác định nguyên nhân.
- E2E (stack dựng lại từ nhánh): API 133 đạt (+7), giao diện 78 đạt (+4: sửa tên ở admin → trang công khai hiện đúng → liên kết cũ chuyển hướng → khôi phục), 0 lỗi, 0 bỏ qua.
- Hai dòng log console cũ đã truy ra: 404 `check-in` là phép thử âm tính cố ý; 400 phía bệnh nhân là nút đăng nhập Google (`accounts.google.com`), bên ngoài hệ thống. Trang `/hospital` thỉnh thoảng ghi 400 của `socket.io` polling khi chuyển trang (phiên cũ bị đóng), vô hại.

**Còn lại / không làm:** `scripts/migrate-v1-to-v2.js` (nhập dữ liệu v1) vẫn ghi `clinics`; script này chỉ đúng với schema v2 gốc và đã lệch từ các pha trước. 6c (bỏ lớp tương thích S1–S6, `bookingData`, `legacy*`) chưa làm.

### Pha 6c — bỏ mã trạng thái cũ và hình dạng API cũ (XONG một phần, 02/12)
Pha 6 gốc ghi "xoá `legacy*`, dọn API". Khi xem xét, các tệp `legacy*` gồm hai loại khác nhau; chỉ loại thứ nhất là *lớp tương thích* thật:
1. **Mã trạng thái S1–S6 và hình dạng `bookingData` (làm xong).** Chúng mô tả mô hình cũ (trạng thái thu tiền nằm trên lịch hẹn; hoá đơn là chuỗi JSON).
2. **Hình dạng JSON của nội dung** (`Doctor_Infor`, `Markdown`, lịch trực…): là *hợp đồng API* mà hàng chục màn hình bệnh nhân/bác sĩ/quản trị đang dùng; nguồn dữ liệu đã là mô hình v3. **Giữ lại, đổi tên cho đúng bản chất** (không còn tên `legacy*`), không viết lại.

**Đã làm**
- Bỏ `statusId`/`statusDataPatient` (thuộc tính ảo) khỏi `Appointment`, bỏ `LEGACY_LABELS`/`legacyCodeOf`/`legacyStatus`. Mọi nơi dùng `status` chữ (HELD/CONFIRMED/FULFILLED/CANCELLED/EXPIRED/NO_SHOW). Sự kiện socket `BOOKING_CONFIRMED` trả `status: "HELD"` thay `statusId: "S1"`.
- API danh sách lịch hẹn (`/api/get-list-patient-for-doctor`): bác sĩ thấy `status` chữ; thu ngân thấy `invoice` = `{ id, status (UNPAID/PAID/VOID), total, examinationFee, medicineFee, medicinesCount, paymentMethod, cashier, paidAt, note, issuedAt }` — **số tiền là SỐ**, thời điểm là mili giây — thay `bookingData` (chuỗi, kèm trường sai chính tả `totalPrire`) và `statusId` S5/S6.
- API lịch của bệnh nhân: `status` là nhãn tiếng Việt theo `status` thật (thêm `statusCode`); hết "Lịch hẹn mới" cho cả lịch chờ xác nhận.
- Migration `20261215000000-drop-status-codes` (hoàn tác được): xoá 6 dòng `reference_codes` type `STATUS` (không còn khoá ngoại nào trỏ tới); bỏ khỏi seeder.
- Đổi tên: `legacyShapes`→`contentShapes`, `legacyDoctor`→`doctorShapes`, `legacyMisc`→`apiHelpers`, `legacyContent`→`contentHelpers`; `legacyDoctorInfor`→`doctorInforShape`, `legacyMarkdown`→`markdownShape`, `legacyMedicine`→`medicineShape`, `legacyBooking`→`appointmentRow`; chú thích đầu tệp viết lại cho đúng.
- Frontend: màn thu ngân (`ManagePaymentPatient`, `PaymentModal`, `ReceiptModal`) đọc `invoice` (lọc UNPAID/PAID, bỏ nhãn "(S5)/(S6)", bỏ đoán số tiền từ chuỗi); màn bác sĩ (`ManagePatient`) dùng `status`.
- Dữ liệu demo: `seed-demo` thiếu bản dịch hồ sơ bác sĩ (vi/en), nên các API nối bắt buộc với bản dịch (trang chủ "bác sĩ nổi bật", danh sách lịch của bác sĩ) **không thấy bác sĩ demo**; đã bổ sung.

**Kiểm chứng**
- Diễn tập trên CSDL thử: lên → 39/39 chỉ số khớp; xuống → 6 dòng STATUS về lại; lên lại. CSDL demo thật: sao lưu `clinic_queue-truoc-pha6c.sql`, 39/39 khớp.
- `RUN_DB_TESTS=1 npm test`: 139/139 (các test `legacy.flow`, `payment.security`, `reminder` chuyển sang `status` chữ và kiểm `invoice`; thêm khẳng định không còn `statusId`/`bookingData`).
- E2E (image dựng lại từ nhánh): API 140 đạt (+3: tạo ca thật — vé lịch hẹn khám xong → lịch FULFILLED, hoá đơn UNPAID 250.000 là số — rồi đọc lại qua danh sách bác sĩ và thu ngân), giao diện 82 đạt (+4), 0 lỗi, 0 bỏ qua.

**Chưa làm / giới hạn thật**
- **Màn thu ngân theo lịch hẹn vẫn là màn riêng** (`/system/manage-payment`, thanh toán qua socket `SEND_PAYMENT` và PayOS theo `bookingId`) cạnh màn thu tiền hợp nhất (`/system/walk-in-billing`, `/api/billing/*`). Chỉ đổi dữ liệu nó đọc; gộp hai màn thành một là việc viết lại giao diện lớn, để ngoài phạm vi.
- E2E giao diện kiểm màn thu ngân/bác sĩ *mở được, lọc hoạt động, không còn nhãn S5/S6*, nhưng **không có dòng dữ liệu thật hiển thị trên bảng thu ngân** (đã kiểm hình dạng dữ liệu ở E2E API). Hiển thị tiền/hình thức trên từng dòng chưa có test tự động.
- Tên trường cũ vẫn còn trong hợp đồng API: `patientId` của danh sách lịch hẹn = id **tài khoản đặt lịch** (người được khám là `patientProfileId`), alias `patientData` = tài khoản đặt lịch, `timeTypeDataPatient`… Đổi chúng chạm luồng kê đơn/gửi hoá đơn của bác sĩ nên chưa làm.
- `scripts/smoke-doctor.js`, `smoke-misc.js`, `legacy-fixture.js` vẫn dùng `statusId` (đã lệch từ trước; xem pha 7).

### Pha 7 — huỷ/dời lịch, đánh giá sau khám, độ chính xác ETA, chất lượng mã (XONG, 06/12)

**Đã làm**
- **Dời lịch** (`appointment_reschedules`, `appointments.reschedule_count`, migration `20261217`): cùng bác sĩ, ≤ 2 lần, còn ≥ 2 giờ (`MAX_RESCHEDULES`, `RESCHEDULE_MIN_HOURS`), khoá hai slot theo thứ tự cố định, nhật ký + thông báo + email. Lịch đã check-in không huỷ/dời được (sửa lỗi để lại vé mồ côi). Nhắc hẹn đổi khoá chống trùng theo số lần dời.
- **Đánh giá sau khám** (`visit_feedback`, migration `20261216`): một đánh giá/lượt khám, chỉ người đặt lịch, chỉ khi COMPLETED; thông báo mời đánh giá khi khám xong; tổng hợp theo ngày/bác sĩ/thời gian chờ thực tế.
- **Độ chính xác ETA** (`GET /api/queue/eta-accuracy`): so ETA đã báo với thời gian chờ thực tế và hai mốc so sánh trên cùng tập ca.
- **Dữ liệu mô phỏng có dán nhãn** (`scripts/seed-sim-metrics.js`): chỉ gắn vào lượt khám của `seed-history`, đánh dấu `features.simulated` / comment `[mô phỏng]`, màn hình tự cảnh báo, `--purge` xoá sạch.
- **Chất lượng mã:** logger có mức độ (`LOG_LEVEL`), ESLint, GitHub Actions (backend/frontend/ai-service), `npm audit` phần chạy thật 40 → 9 (0 mức cao/nghiêm trọng; gỡ `node-html-to-image` không dùng, nâng `puppeteer` 26 và `nodemailer` 10 — **sửa lỗi PDF đơn thuốc** do `page.pdf()` đổi sang `Uint8Array`; có `npm run smoke:pdf`).

**Giới hạn thật:** dời lịch chưa cho đổi bác sĩ; đánh giá chỉ cho lịch đặt trước (vãng lai không có tài khoản) và có thiên lệch người trả lời; số liệu độ chính xác ETA thật còn ít; xuất PDF đơn thuốc **trong container Docker chưa được kiểm chứng** (ảnh nền Alpine thường thiếu thư viện cho Chromium của puppeteer; đã kiểm PDF chạy tốt trên máy dev bằng `npm run smoke:pdf`).
