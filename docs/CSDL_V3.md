# Cơ sở dữ liệu v3 (sinh tự động từ schema thật)

> Tệp này do `scripts/gen-schema-doc.js` sinh từ `information_schema` của CSDL `clinic_queue` sau 17 migration (mới nhất: `20261217000000-reschedule.js`). **Đừng sửa tay**; chạy lại script sau mỗi migration. Lý do thiết kế xem `THIET_KE_V3.md`.

- Số bảng: **52** (không tính `SequelizeMeta`); khoá ngoại: **72**; ràng buộc CHECK: **34**.
- Tên cột trong CSDL là snake_case; mã nguồn JS giữ tên cũ (ticket, timeType, bookingId…) qua ánh xạ `field` của Sequelize.

## 1. Sơ đồ quan hệ (ER) — mọi khoá ngoại thật

### Người dùng, phân quyền, nhật ký

```mermaid
erDiagram
  users |o--o{ access_audit_logs : "user_id"
  users |o--o{ app_settings : "updated_by"
  users ||--o{ device_tokens : "user_id"
  users ||--o{ messages : "receiver_id"
  users ||--o{ messages : "sender_id"
  users ||--o{ notifications : "user_id"
  rbac_permissions ||--o{ rbac_role_permissions : "permission_code"
  rbac_roles ||--o{ rbac_role_permissions : "role_code"
  users ||--o{ refresh_tokens : "user_id"
  reference_codes |o--o{ users : "gender_code"
  reference_codes |o--o{ users : "position_code"
  rbac_roles ||--o{ users : "role_code"
```

### Bệnh nhân và lịch hẹn

```mermaid
erDiagram
  patients ||--o{ account_patients : "patient_id"
  users ||--o{ account_patients : "user_id"
  appointments ||--o{ appointment_reschedules : "appointment_id"
  users |o--o{ appointment_reschedules : "by_user_id"
  users ||--o{ appointment_slots : "doctor_id"
  rooms |o--o{ appointment_slots : "room_id"
  time_slots ||--o{ appointment_slots : "time_code"
  users ||--o{ appointments : "booked_by_user_id"
  patients |o--o{ appointments : "patient_id"
  appointment_slots ||--o{ appointments : "doctor_id,work_date,time_code"
  reference_codes |o--o{ patients : "gender_code"
```

### Hàng đợi và lượt khám

```mermaid
erDiagram
  rooms ||--o{ queue_counters : "room_id"
  users |o--o{ queue_events : "actor_user_id"
  visits ||--o{ queue_events : "visit_id"
  specialties |o--o{ rooms : "specialty_id"
  users |o--o{ visit_calls : "called_by"
  visits ||--o{ visit_calls : "visit_id"
  appointments |o--o{ visits : "appointment_id"
  users |o--o{ visits : "checked_in_by"
  users ||--o{ visits : "doctor_id"
  patients ||--o{ visits : "patient_id"
  priority_reasons |o--o{ visits : "priority_reason_code"
  rooms ||--o{ visits : "room_id"
  users |o--o{ visits : "triaged_by"
```

### Khám bệnh, hoá đơn, thanh toán

```mermaid
erDiagram
  users ||--o{ encounters : "doctor_id"
  visits ||--o{ encounters : "visit_id"
  invoices ||--o{ invoice_items : "invoice_id"
  visits ||--o{ invoices : "visit_id"
  users |o--o{ payments : "cashier_id"
  invoices ||--o{ payments : "invoice_id"
  encounters ||--o{ prescription_items : "encounter_id"
  medicines |o--o{ prescription_items : "medicine_id"
  users ||--o{ visit_feedback : "doctor_id"
  users |o--o{ visit_feedback : "user_id"
  visits ||--o{ visit_feedback : "visit_id"
```

### AI và dự đoán thời gian chờ

```mermaid
erDiagram
  ml_model_versions |o--o{ ai_predictions : "model_version_id"
  visits ||--o{ ai_predictions : "visit_id"
  users |o--o{ health_assessments : "user_id"
  appointments |o--o{ symptom_intakes : "booking_id"
  ml_model_versions |o--o{ symptom_intakes : "model_version_id"
  specialties |o--o{ symptom_intakes : "suggested_specialty_id"
  users |o--o{ symptom_intakes : "user_id"
```

### Danh mục, nội dung giới thiệu

```mermaid
erDiagram
  doctor_profiles ||--o{ doctor_profile_translations : "doctor_id"
  users ||--o{ doctor_profiles : "doctor_id"
  reference_codes |o--o{ doctor_profiles : "payment_code"
  reference_codes ||--o{ doctor_profiles : "price_code"
  reference_codes |o--o{ doctor_profiles : "province_code"
  specialties ||--o{ doctor_profiles : "specialty_id"
  appointments ||--o{ feedbacks : "booking_id"
  handbooks ||--o{ handbook_translations : "handbook_id"
  hospital_profile ||--o{ hospital_profile_translations : "hospital_id"
  facilities ||--o{ packages : "facility_id"
  specialties |o--o{ packages : "specialty_id"
  questions ||--o{ question_options : "question_id"
  category_questions ||--o{ questions : "category_question_id"
  specialties ||--o{ specialty_translations : "specialty_id"
```

### Lưu trữ dữ liệu cũ

```mermaid
erDiagram
  appointments |o--o{ legacy_medical_records : "booking_id"
  users ||--o{ legacy_medical_records : "doctor_id"
  users ||--o{ legacy_medical_records : "patient_id"
  patients |o--o{ legacy_medical_records : "patient_profile_id"
```

## 2. Chi tiết từng bảng

### Người dùng, phân quyền, nhật ký

#### `users`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `email` | varchar(191) | không |  |  |
| `password` | varchar(255) | có |  | bcrypt hash; NULL = tài khoản khách chưa đặt mật khẩu |
| `first_name` | varchar(100) | không |  |  |
| `last_name` | varchar(100) | không |  |  |
| `phone_number` | varchar(32) | có |  |  |
| `address` | varchar(255) | có |  |  |
| `gender_code` | varchar(32) | có |  |  |
| `position_code` | varchar(32) | có |  | Học hàm/học vị (bác sĩ) |
| `role_code` | varchar(32) | không | R3 |  |
| `image` | longblob | có |  |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `token_version` | int unsigned | không | 0 | Tăng khi đổi quyền/khoá/đăng xuất mọi nơi -> thu hồi token |
| `last_login_at` | datetime | có |  |  |
| `deleted_at` | datetime | có |  | Xoá mềm: bản ghi y tế/thanh toán không bao giờ mất tham chiếu |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `gender_code` → `reference_codes(code)` (xoá: SET NULL)
- FK `position_code` → `reference_codes(code)` (xoá: SET NULL)
- FK `role_code` → `rbac_roles(code)` (xoá: RESTRICT)
- UNIQUE `uq_users_email` (email)

#### `refresh_tokens`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `user_id` | bigint unsigned | không |  |  |
| `token_hash` | char(64) | không |  |  |
| `expires_at` | datetime | không |  |  |
| `revoked_at` | datetime | có |  |  |
| `replaced_by_hash` | char(64) | có |  |  |
| `ip` | varchar(64) | có |  |  |
| `user_agent` | varchar(255) | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `user_id` → `users(id)` (xoá: CASCADE)
- UNIQUE `uq_refresh_tokens_hash` (token_hash)

#### `device_tokens`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `user_id` | bigint unsigned | không |  |  |
| `token` | varchar(512) | không |  |  |
| `token_hash` | char(64) | không |  |  |
| `platform` | varchar(16) | không | web |  |
| `last_seen_at` | datetime | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `user_id` → `users(id)` (xoá: CASCADE)
- UNIQUE `uq_device_tokens_hash` (token_hash)

#### `rbac_roles`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `code` | varchar(32) | không |  | PK |
| `name` | varchar(64) | không |  |  |
| `description` | varchar(255) | có |  |  |
| `is_system` | tinyint(1) | không | 0 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- UNIQUE `uq_rbac_roles_name` (name)

#### `rbac_permissions`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `code` | varchar(64) | không |  | PK |
| `group` | varchar(32) | không |  |  |
| `description` | varchar(255) | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

#### `rbac_role_permissions`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `role_code` | varchar(32) | không |  | PK |
| `permission_code` | varchar(64) | không |  | PK |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `permission_code` → `rbac_permissions(code)` (xoá: CASCADE)
- FK `role_code` → `rbac_roles(code)` (xoá: CASCADE)

#### `access_audit_logs`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `user_id` | bigint unsigned | có |  |  |
| `role_code` | varchar(32) | có |  |  |
| `action` | varchar(64) | không |  |  |
| `resource` | varchar(64) | có |  |  |
| `resource_id` | varchar(64) | có |  |  |
| `result` | enum('ALLOWED','DENIED','FAILED') | không | ALLOWED |  |
| `ip` | varchar(64) | có |  |  |
| `meta` | text | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `user_id` → `users(id)` (xoá: SET NULL)

#### `app_settings`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `key` | varchar(64) | không |  | PK |
| `value` | json | không |  |  |
| `updated_by` | bigint unsigned | có |  |  |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `updated_by` → `users(id)` (xoá: SET NULL)

#### `notifications`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `user_id` | bigint unsigned | không |  |  |
| `type` | varchar(40) | không |  |  |
| `channel` | enum('PUSH','EMAIL','SMS','INAPP') | không | INAPP |  |
| `title` | varchar(255) | không |  |  |
| `body` | text | có |  |  |
| `payload` | json | có |  |  |
| `dedupe_key` | varchar(100) | có |  | Chống gửi trùng (vd. proximity:<ticket>:<n>) |
| `sent_at` | datetime | có |  |  |
| `read_at` | datetime | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `user_id` → `users(id)` (xoá: CASCADE)
- UNIQUE `uq_notifications_dedupe` (dedupe_key)

#### `messages`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `sender_id` | bigint unsigned | không |  |  |
| `receiver_id` | bigint unsigned | không |  |  |
| `body` | text | có |  |  |
| `file_url` | varchar(512) | có |  |  |
| `file_type` | varchar(100) | có |  |  |
| `file_name` | varchar(255) | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `receiver_id` → `users(id)` (xoá: CASCADE)
- FK `sender_id` → `users(id)` (xoá: CASCADE)

### Bệnh nhân và lịch hẹn

#### `patients`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `full_name` | varchar(200) | không |  |  |
| `date_of_birth` | date | có |  |  |
| `gender_code` | varchar(32) | có |  |  |
| `phone_number` | varchar(32) | có |  |  |
| `address` | varchar(255) | có |  |  |
| `insurance_number` | varchar(32) | có |  |  |
| `blood_type` | enum('A+','A-','B+','B-','AB+','AB-','O+','O-') | có |  |  |
| `allergies` | text | có |  |  |
| `chronic_conditions` | text | có |  |  |
| `deleted_at` | datetime | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `gender_code` → `reference_codes(code)` (xoá: SET NULL)

#### `account_patients`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `user_id` | bigint unsigned | không |  | Tài khoản quản lý hồ sơ |
| `patient_id` | bigint unsigned | không |  |  |
| `relationship` | enum('SELF','CHILD','PARENT','SPOUSE','OTHER') | không | SELF |  |
| `self_flag` | tinyint | có |  | cột sinh |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `patient_id` → `patients(id)` (xoá: CASCADE)
- FK `user_id` → `users(id)` (xoá: CASCADE)
- UNIQUE `uq_account_one_self` (user_id,self_flag)
- UNIQUE `uq_account_patient` (user_id,patient_id)

#### `appointments`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `code` | varchar(16) | không |  | Mã vé hiển thị cho bệnh nhân |
| `doctor_id` | bigint unsigned | không |  |  |
| `work_date` | date | không |  |  |
| `time_code` | varchar(32) | không |  |  |
| `booked_by_user_id` | bigint unsigned | không |  | Tài khoản đặt lịch |
| `patient_id` | bigint unsigned | có |  | Người được khám (bản thân/người thân) |
| `status` | enum('HELD','CONFIRMED','FULFILLED','CANCELLED','EXPIRED','NO_SHOW') | không | HELD |  |
| `source` | enum('ONLINE','WALK_IN') | không | ONLINE |  |
| `symptoms` | text | có |  |  |
| `confirm_token_hash` | char(64) | có |  | sha256 của token xác nhận email |
| `hold_expires_at` | datetime | có |  | Hạn giữ chỗ khi chưa xác nhận (S1) |
| `confirmed_at` | datetime | có |  |  |
| `cancelled_at` | datetime | có |  |  |
| `cancel_reason` | varchar(255) | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `holds_slot` | tinyint | có |  | cột sinh |
| `reschedule_count` | tinyint unsigned | không | 0 |  |

- FK `booked_by_user_id` → `users(id)` (xoá: RESTRICT)
- FK `patient_id` → `patients(id)` (xoá: SET NULL)
- FK `doctor_id,work_date,time_code` → `appointment_slots(doctor_id,work_date,time_code)` (xoá: RESTRICT)
- UNIQUE `uq_appointments_booker_slot` (booked_by_user_id,work_date,time_code,holds_slot)
- UNIQUE `uq_appointments_code` (code)
- UNIQUE `uq_appointments_confirm_token` (confirm_token_hash)

#### `appointment_reschedules`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `appointment_id` | bigint unsigned | không |  |  |
| `from_date` | date | không |  |  |
| `from_time` | varchar(32) | không |  |  |
| `to_date` | date | không |  |  |
| `to_time` | varchar(32) | không |  |  |
| `by_user_id` | bigint unsigned | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `appointment_id` → `appointments(id)` (xoá: CASCADE)
- FK `by_user_id` → `users(id)` (xoá: SET NULL)

#### `appointment_slots`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `doctor_id` | bigint unsigned | không |  |  |
| `work_date` | date | không |  |  |
| `time_code` | varchar(32) | không |  |  |
| `capacity` | smallint unsigned | không | 1 |  |
| `room_id` | bigint unsigned | có |  |  |
| `is_closed` | tinyint(1) | không | 0 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `doctor_id` → `users(id)` (xoá: RESTRICT)
- FK `room_id` → `rooms(id)` (xoá: SET NULL)
- FK `time_code` → `time_slots(code)` (xoá: NO ACTION)
- UNIQUE `uq_slots_slot` (doctor_id,work_date,time_code)
- CHECK `chk_slots_capacity`: `(`capacity` >= 1)`

#### `time_slots`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `code` | varchar(32) | không |  | PK |
| `start_time` | time | không |  |  |
| `end_time` | time | không |  |  |
| `shift` | enum('MORNING','AFTERNOON') | không |  |  |
| `sort_order` | int unsigned | không | 0 |  |

- CHECK `chk_time_slots_range`: `(`start_time` < `end_time`)`

### Hàng đợi và lượt khám

#### `visits`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `appointment_id` | bigint unsigned | có |  | NULL = bệnh nhân vãng lai |
| `room_id` | bigint unsigned | không |  |  |
| `doctor_id` | bigint unsigned | không |  |  |
| `patient_id` | bigint unsigned | không |  |  |
| `visit_date` | date | không |  |  |
| `shift` | enum('MORNING','AFTERNOON') | không |  |  |
| `seq` | int unsigned | không |  |  |
| `display_no` | varchar(16) | không |  |  |
| `source` | enum('APPOINTMENT','WALK_IN') | không | APPOINTMENT |  |
| `priority` | enum('NORMAL','PRIORITY','EMERGENCY') | không | NORMAL |  |
| `priority_reason_code` | varchar(32) | có |  |  |
| `triaged_by` | bigint unsigned | có |  |  |
| `triaged_at` | datetime(3) | có |  |  |
| `triage_note` | varchar(500) | có |  |  |
| `status` | enum('WAITING','CALLED','IN_PROGRESS','COMPLETED','NO_SHOW','CANCELLED') | không | WAITING |  |
| `check_in_at` | datetime | có |  |  |
| `checked_in_by` | bigint unsigned | có |  |  |
| `called_at` | datetime | có |  |  |
| `call_count` | tinyint unsigned | không | 0 |  |
| `started_at` | datetime | có |  |  |
| `finished_at` | datetime | có |  |  |
| `postponed_count` | tinyint unsigned | không | 0 |  |
| `sort_at` | datetime(3) | không | CURRENT_TIMESTAMP(3) | cột sinh; Khoá sắp xếp trong hàng đợi |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `appointment_id` → `appointments(id)` (xoá: RESTRICT)
- FK `checked_in_by` → `users(id)` (xoá: SET NULL)
- FK `doctor_id` → `users(id)` (xoá: RESTRICT)
- FK `patient_id` → `patients(id)` (xoá: RESTRICT)
- FK `priority_reason_code` → `priority_reasons(code)` (xoá: RESTRICT)
- FK `room_id` → `rooms(id)` (xoá: RESTRICT)
- FK `triaged_by` → `users(id)` (xoá: SET NULL)
- UNIQUE `uq_visits_appointment` (appointment_id)
- UNIQUE `uq_visits_seq` (room_id,visit_date,shift,seq)
- CHECK `chk_visits_priority_reason`: `(((`priority` = _utf8mb4\'NORMAL\') and (`priority_reason_code` is null)) or ((`priority` <> _utf8mb4\'NORMAL\') and (`priority_reason_code` is not null)))`
- CHECK `chk_visits_source_appointment`: `(((`source` = _utf8mb4\'WALK_IN\') and (`appointment_id` is null)) or ((`source` = _utf8mb4\'APPOINTMENT\') and (`appointment_id` is not null)))`

#### `visit_calls`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `visit_id` | bigint unsigned | không |  |  |
| `called_at` | datetime(3) | không |  |  |
| `called_by` | bigint unsigned | có |  |  |
| `channel` | enum('DOCTOR','SYSTEM') | không | DOCTOR |  |

- FK `called_by` → `users(id)` (xoá: SET NULL)
- FK `visit_id` → `visits(id)` (xoá: CASCADE)

#### `queue_counters`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `room_id` | bigint unsigned | không |  | PK |
| `visit_date` | date | không |  | PK |
| `shift` | enum('MORNING','AFTERNOON') | không |  | PK |
| `last_seq` | int unsigned | không | 0 |  |

- FK `room_id` → `rooms(id)` (xoá: CASCADE)

#### `queue_events`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `visit_id` | bigint unsigned | không |  |  |
| `event_type` | varchar(32) | không |  |  |
| `actor_user_id` | bigint unsigned | có |  |  |
| `payload` | json | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `actor_user_id` → `users(id)` (xoá: SET NULL)
- FK `visit_id` → `visits(id)` (xoá: CASCADE)

#### `priority_reasons`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `code` | varchar(32) | không |  | PK |
| `name_vi` | varchar(120) | không |  |  |
| `name_en` | varchar(120) | không |  |  |
| `kind` | enum('PRIORITY','EMERGENCY') | không |  |  |
| `auto_by_age` | tinyint(1) | không | 0 | Hệ thống tự gán theo ngày sinh |
| `sort_order` | smallint | không | 0 |  |

#### `rooms`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `specialty_id` | bigint unsigned | có |  |  |
| `code` | varchar(32) | không |  |  |
| `name` | varchar(100) | không |  |  |
| `floor` | varchar(16) | có |  |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `specialty_id` → `specialties(id)` (xoá: SET NULL)
- UNIQUE `uq_rooms_code` (code)

### Khám bệnh, hoá đơn, thanh toán

#### `encounters`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `visit_id` | bigint unsigned | không |  |  |
| `doctor_id` | bigint unsigned | không |  |  |
| `diagnosis` | text | có |  |  |
| `clinical_exam` | text | có |  |  |
| `detail_exam` | text | có |  |  |
| `conclusion` | text | có |  |  |
| `advice` | text | có |  |  |
| `allergy` | text | có |  |  |
| `document` | longblob | có |  | PDF đơn thuốc/hoá đơn (base64) |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `doctor_id` → `users(id)` (xoá: RESTRICT)
- FK `visit_id` → `visits(id)` (xoá: RESTRICT)
- UNIQUE `uq_encounters_visit` (visit_id)

#### `prescription_items`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `encounter_id` | bigint unsigned | không |  |  |
| `medicine_id` | bigint unsigned | có |  |  |
| `name` | varchar(255) | không |  |  |
| `quantity` | int unsigned | không | 1 |  |
| `unit_price` | decimal(12,0) | không | 0 |  |
| `dosage` | varchar(255) | có |  |  |
| `instruction` | varchar(500) | có |  |  |
| `sort_order` | int unsigned | không | 0 |  |

- FK `encounter_id` → `encounters(id)` (xoá: CASCADE)
- FK `medicine_id` → `medicines(id)` (xoá: SET NULL)
- CHECK `chk_pi_price`: `(`unit_price` >= 0)`
- CHECK `chk_pi_quantity`: `(`quantity` >= 1)`

#### `medicines`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `name` | varchar(255) | không |  |  |
| `unit` | varchar(50) | có |  |  |
| `description` | text | có |  |  |
| `price` | decimal(12,2) | không | 0.00 |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- UNIQUE `uq_medicines_name` (name)
- CHECK `chk_medicines_price`: `(`price` >= 0)`

#### `invoices`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `visit_id` | bigint unsigned | không |  |  |
| `status` | enum('UNPAID','PAID','VOID') | không | UNPAID |  |
| `total` | decimal(12,0) | không | 0 |  |
| `issued_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `visit_id` → `visits(id)` (xoá: RESTRICT)
- UNIQUE `uq_invoices_visit` (visit_id)
- CHECK `chk_invoices_total`: `(`total` >= 0)`

#### `invoice_items`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `invoice_id` | bigint unsigned | không |  |  |
| `kind` | enum('EXAM','MEDICINE','TEST','OTHER') | không |  |  |
| `description` | varchar(255) | không |  |  |
| `quantity` | int unsigned | không | 1 |  |
| `unit_price` | decimal(12,0) | không | 0 |  |
| `line_total` | decimal(14,0) | có |  | cột sinh |

- FK `invoice_id` → `invoices(id)` (xoá: CASCADE)
- CHECK `chk_ii_price`: `(`unit_price` >= 0)`
- CHECK `chk_ii_qty`: `(`quantity` >= 1)`

#### `payments`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `invoice_id` | bigint unsigned | không |  |  |
| `method` | varchar(20) | không | CASH |  |
| `amount` | decimal(12,0) | không |  |  |
| `paid_at` | datetime | không |  |  |
| `cashier_name` | varchar(255) | có |  |  |
| `cashier_id` | bigint unsigned | có |  |  |
| `gateway_ref` | varchar(64) | có |  | Mã giao dịch PayOS/Casso – chống xử lý webhook trùng |
| `note` | varchar(500) | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `cashier_id` → `users(id)` (xoá: SET NULL)
- FK `invoice_id` → `invoices(id)` (xoá: RESTRICT)
- UNIQUE `uq_payments_gateway_ref` (gateway_ref)
- CHECK `chk_payment_tx_amount`: `(`amount` >= 0)`

#### `visit_feedback`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `visit_id` | bigint unsigned | không |  |  |
| `user_id` | bigint unsigned | có |  |  |
| `doctor_id` | bigint unsigned | không |  |  |
| `rating` | tinyint unsigned | không |  |  |
| `wait_rating` | tinyint unsigned | có |  |  |
| `doctor_rating` | tinyint unsigned | có |  |  |
| `comment` | varchar(1000) | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `doctor_id` → `users(id)` (xoá: CASCADE)
- FK `user_id` → `users(id)` (xoá: SET NULL)
- FK `visit_id` → `visits(id)` (xoá: CASCADE)
- UNIQUE `uq_vf_visit` (visit_id)
- CHECK `chk_vf_doctor`: `((`doctor_rating` is null) or (`doctor_rating` between 1 and 5))`
- CHECK `chk_vf_rating`: `(`rating` between 1 and 5)`
- CHECK `chk_vf_wait`: `((`wait_rating` is null) or (`wait_rating` between 1 and 5))`

### AI và dự đoán thời gian chờ

#### `ai_predictions`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `visit_id` | bigint unsigned | không |  |  |
| `model_version_id` | bigint unsigned | có |  |  |
| `predicted_duration_min` | decimal(6,2) | không |  |  |
| `predicted_wait_min` | decimal(6,2) | có |  |  |
| `actual_duration_min` | decimal(6,2) | có |  |  |
| `actual_wait_min` | decimal(6,2) | có |  |  |
| `features` | json | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `model_version_id` → `ml_model_versions(id)` (xoá: SET NULL)
- FK `visit_id` → `visits(id)` (xoá: CASCADE)

#### `ml_model_versions`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `kind` | enum('DURATION','TRIAGE') | không |  |  |
| `version` | varchar(50) | không |  |  |
| `algorithm` | varchar(50) | không |  |  |
| `metrics` | json | có |  |  |
| `artifact_path` | varchar(255) | có |  |  |
| `trained_at` | datetime | có |  |  |
| `is_active` | tinyint(1) | không | 0 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- UNIQUE `uq_ml_versions` (kind,version)

#### `symptom_intakes`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `booking_id` | bigint unsigned | có |  |  |
| `user_id` | bigint unsigned | có |  |  |
| `raw_text` | text | không |  |  |
| `severity` | enum('MILD','MODERATE','SEVERE') | có |  |  |
| `onset_days` | smallint unsigned | có |  |  |
| `suggested_specialty_id` | bigint unsigned | có |  |  |
| `confidence` | decimal(4,3) | có |  |  |
| `urgency` | enum('ROUTINE','URGENT','EMERGENCY') | có |  |  |
| `model_version_id` | bigint unsigned | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `booking_id` → `appointments(id)` (xoá: SET NULL)
- FK `model_version_id` → `ml_model_versions(id)` (xoá: SET NULL)
- FK `suggested_specialty_id` → `specialties(id)` (xoá: SET NULL)
- FK `user_id` → `users(id)` (xoá: SET NULL)
- CHECK `chk_si_confidence`: `((`confidence` is null) or (`confidence` between 0 and 1))`

#### `health_assessments`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `user_id` | bigint unsigned | có |  |  |
| `guest_key` | varchar(64) | có |  | Định danh khách chưa đăng nhập (vd. user_1755943911197) |
| `total_score` | int | không | 0 |  |
| `max_score` | int | không | 0 |  |
| `percentage` | decimal(5,2) | không | 0.00 |  |
| `health_level` | varchar(100) | có |  |  |
| `answers` | json | có |  |  |
| `ai_advice` | text | có |  |  |
| `completed_at` | datetime | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `user_id` → `users(id)` (xoá: RESTRICT)
- CHECK `chk_ha_owner`: `((`user_id` is not null) or (`guest_key` is not null))`

### Danh mục, nội dung giới thiệu

#### `reference_codes`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `type` | varchar(32) | không |  | GENDER\|POSITION\|PRICE\|PROVINCE\|PAYMENT\|ROLE\|STATUS\|TIME |
| `code` | varchar(32) | không |  | Mã duy nhất toàn cục (R1, S2, T3, PRI1...) |
| `label_vi` | varchar(255) | không |  |  |
| `label_en` | varchar(255) | không |  |  |
| `sort_order` | smallint unsigned | không | 0 |  |
| `numeric_value` | decimal(14,2) | có |  | Giá trị số (vd. mức giá khám) |
| `meta` | json | có |  | Dữ liệu thêm (vd. TIME: {"start":"08:00","end":"09:00"}) |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- UNIQUE `uq_reference_codes_code` (code)

#### `specialties`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `image` | longblob | có |  |  |
| `sort_order` | smallint unsigned | không | 0 |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

#### `specialty_translations`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `specialty_id` | bigint unsigned | không |  |  |
| `lang` | char(2) | không |  |  |
| `name` | varchar(255) | không |  |  |
| `description` | mediumtext | có |  |  |
| `content_markdown` | mediumtext | có |  |  |
| `content_html` | mediumtext | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `specialty_id` → `specialties(id)` (xoá: CASCADE)
- UNIQUE `uq_specialty_translations` (specialty_id,lang)
- CHECK `chk_specialty_translations_lang`: `(`lang` in (_utf8mb4\'vi\',_utf8mb4\'en\'))`

#### `hospital_profile`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | tinyint unsigned | không | 1 | PK |
| `image` | longblob | có |  |  |
| `phone_number` | varchar(32) | có |  |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- CHECK `chk_hospital_profile_single`: `(`id` = 1)`

#### `hospital_profile_translations`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `hospital_id` | tinyint unsigned | không | 1 |  |
| `lang` | char(2) | không |  |  |
| `name` | varchar(255) | không |  |  |
| `address` | varchar(255) | có |  |  |
| `description` | mediumtext | có |  |  |
| `content_markdown` | mediumtext | có |  |  |
| `content_html` | mediumtext | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `hospital_id` → `hospital_profile(id)` (xoá: CASCADE)
- UNIQUE `uq_hospital_translations` (hospital_id,lang)
- CHECK `chk_hospital_translations_lang`: `(`lang` in (_utf8mb4\'vi\',_utf8mb4\'en\'))`

#### `facilities`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `name` | varchar(255) | không |  |  |
| `description` | text | có |  |  |
| `logo` | varchar(255) | có |  |  |
| `address` | text | có |  |  |
| `phone` | varchar(32) | có |  |  |
| `email` | varchar(191) | có |  |  |
| `website` | varchar(255) | có |  |  |
| `type` | varchar(32) | có |  |  |
| `level` | varchar(32) | có |  |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `is_featured` | tinyint(1) | không | 0 |  |
| `rating` | decimal(3,2) | không | 0.00 |  |
| `total_reviews` | int unsigned | không | 0 |  |
| `working_hours` | text | có |  |  |
| `services` | text | có |  |  |
| `specialties` | text | có |  |  |
| `images` | text | có |  |  |
| `location` | text | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- CHECK `chk_facilities_images`: `((`images` is null) or json_valid(`images`))`
- CHECK `chk_facilities_location`: `((`location` is null) or json_valid(`location`))`
- CHECK `chk_facilities_rating`: `(`rating` between 0 and 5)`
- CHECK `chk_facilities_services`: `((`services` is null) or json_valid(`services`))`
- CHECK `chk_facilities_specialties`: `((`specialties` is null) or json_valid(`specialties`))`
- CHECK `chk_facilities_working_hours`: `((`working_hours` is null) or json_valid(`working_hours`))`

#### `doctor_profiles`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `doctor_id` | bigint unsigned | không |  | PK; = users.id của bác sĩ |
| `specialty_id` | bigint unsigned | không |  |  |
| `price_code` | varchar(32) | không |  |  |
| `province_code` | varchar(32) | có |  |  |
| `payment_code` | varchar(32) | có |  |  |
| `years_of_experience` | tinyint unsigned | có |  |  |
| `booking_count` | int unsigned | không | 0 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `doctor_id` → `users(id)` (xoá: CASCADE)
- FK `payment_code` → `reference_codes(code)` (xoá: SET NULL)
- FK `price_code` → `reference_codes(code)` (xoá: NO ACTION)
- FK `province_code` → `reference_codes(code)` (xoá: SET NULL)
- FK `specialty_id` → `specialties(id)` (xoá: RESTRICT)

#### `doctor_profile_translations`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `doctor_id` | bigint unsigned | không |  |  |
| `lang` | char(2) | không |  |  |
| `clinic_name` | varchar(255) | có |  |  |
| `clinic_address` | varchar(255) | có |  |  |
| `note` | varchar(500) | có |  |  |
| `description` | mediumtext | có |  |  |
| `content_markdown` | mediumtext | có |  |  |
| `content_html` | mediumtext | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `doctor_id` → `doctor_profiles(doctor_id)` (xoá: CASCADE)
- UNIQUE `uq_dpt` (doctor_id,lang)
- CHECK `chk_dpt_lang`: `(`lang` in (_utf8mb4\'vi\',_utf8mb4\'en\'))`

#### `packages`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `facility_id` | bigint unsigned | không |  |  |
| `specialty_id` | bigint unsigned | có |  |  |
| `name` | varchar(255) | không |  |  |
| `description` | text | có |  |  |
| `price` | decimal(12,2) | không | 0.00 |  |
| `image` | varchar(255) | có |  |  |
| `category` | varchar(100) | có |  |  |
| `gender` | enum('male','female','both') | không | both |  |
| `age_range` | varchar(32) | có |  |  |
| `duration` | int unsigned | có |  | phút |
| `is_active` | tinyint(1) | không | 1 |  |
| `is_featured` | tinyint(1) | không | 0 |  |
| `included_services` | text | có |  |  |
| `excluded_services` | text | có |  |  |
| `requirements` | text | có |  |  |
| `notes` | text | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `facility_id` → `facilities(id)` (xoá: RESTRICT)
- FK `specialty_id` → `specialties(id)` (xoá: SET NULL)
- CHECK `chk_packages_excluded`: `((`excluded_services` is null) or json_valid(`excluded_services`))`
- CHECK `chk_packages_included`: `((`included_services` is null) or json_valid(`included_services`))`
- CHECK `chk_packages_price`: `(`price` >= 0)`

#### `handbooks`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `image` | longblob | có |  |  |
| `category` | varchar(100) | có |  |  |
| `authors` | text | có |  |  |
| `reviewers` | text | có |  |  |
| `published_on` | date | có |  |  |
| `last_reviewed_on` | date | có |  |  |
| `views` | int unsigned | không | 0 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- CHECK `chk_handbooks_authors`: `((`authors` is null) or json_valid(`authors`))`
- CHECK `chk_handbooks_reviewers`: `((`reviewers` is null) or json_valid(`reviewers`))`

#### `handbook_translations`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `handbook_id` | bigint unsigned | không |  |  |
| `lang` | char(2) | không |  |  |
| `title` | varchar(255) | không |  |  |
| `description` | mediumtext | có |  |  |
| `content_markdown` | mediumtext | có |  |  |
| `content_html` | mediumtext | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `handbook_id` → `handbooks(id)` (xoá: CASCADE)
- UNIQUE `uq_handbook_translations` (handbook_id,lang)
- CHECK `chk_handbook_translations_lang`: `(`lang` in (_utf8mb4\'vi\',_utf8mb4\'en\'))`

#### `feedbacks`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `booking_id` | bigint unsigned | không |  |  |
| `doctor_rating` | tinyint unsigned | có |  |  |
| `wait_accuracy_rating` | tinyint unsigned | có |  |  |
| `comment` | text | có |  |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `booking_id` → `appointments(id)` (xoá: CASCADE)
- UNIQUE `uq_feedbacks_booking` (booking_id)
- CHECK `chk_feedbacks_doctor`: `((`doctor_rating` is null) or (`doctor_rating` between 1 and 5))`
- CHECK `chk_feedbacks_wait`: `((`wait_accuracy_rating` is null) or (`wait_accuracy_rating` between 1 and 5))`

#### `questions`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `category_question_id` | bigint unsigned | không |  |  |
| `question_text` | text | không |  |  |
| `sort_order` | smallint unsigned | không | 0 |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `category_question_id` → `category_questions(id)` (xoá: RESTRICT)

#### `question_options`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `question_id` | bigint unsigned | không |  |  |
| `option_text` | varchar(255) | không |  |  |
| `score` | int | không | 0 |  |
| `sort_order` | smallint unsigned | không | 0 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `question_id` → `questions(id)` (xoá: CASCADE)

#### `category_questions`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `title` | varchar(255) | không |  |  |
| `description` | text | có |  |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

### Lưu trữ dữ liệu cũ

#### `legacy_medical_records`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK; tự tăng |
| `booking_id` | bigint unsigned | có |  |  |
| `patient_id` | bigint unsigned | không |  |  |
| `patient_profile_id` | bigint unsigned | có |  |  |
| `doctor_id` | bigint unsigned | không |  |  |
| `description` | mediumtext | có |  | JSON: chẩn đoán, khám lâm sàng, đơn thuốc... |
| `document` | longblob | có |  | PDF đơn thuốc/hoá đơn |
| `created_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |
| `updated_at` | datetime | không | CURRENT_TIMESTAMP | cột sinh |

- FK `booking_id` → `appointments(id)` (xoá: SET NULL)
- FK `doctor_id` → `users(id)` (xoá: RESTRICT)
- FK `patient_id` → `users(id)` (xoá: RESTRICT)
- FK `patient_profile_id` → `patients(id)` (xoá: SET NULL)
- UNIQUE `uq_medical_records_booking` (booking_id)

#### `legacy_clinics`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK |
| `image` | longblob | có |  |  |
| `phone_number` | varchar(32) | có |  |  |
| `is_active` | tinyint(1) | không | 1 |  |
| `created_at` | datetime | có |  |  |
| `updated_at` | datetime | có |  |  |
| `kept` | tinyint(1) | không | 0 |  |

#### `legacy_clinic_translations`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `id` | bigint unsigned | không |  | PK |
| `clinic_id` | bigint unsigned | không |  |  |
| `lang` | char(2) | không |  |  |
| `name` | varchar(255) | không |  |  |
| `address` | varchar(255) | có |  |  |
| `description` | mediumtext | có |  |  |
| `content_markdown` | mediumtext | có |  |  |
| `content_html` | mediumtext | có |  |  |
| `created_at` | datetime | có |  |  |
| `updated_at` | datetime | có |  |  |

#### `legacy_clinic_links`

| Cột | Kiểu | Null | Mặc định | Ghi chú |
|---|---|---|---|---|
| `table_name` | varchar(32) | không |  | PK |
| `row_id` | bigint unsigned | không |  | PK |
| `clinic_id` | bigint unsigned | không |  |  |
| `old_code` | varchar(32) | có |  |  |

## 3. Danh sách migration đã áp dụng

- `20261201000000-baseline-schema.js`
- `20261202000000-queue-engine-columns.js`
- `20261203000000-receptionist-no-emergency.js`
- `20261204000000-payment-for-walkin-ticket.js`
- `20261205000000-patients-split.js`
- `20261206000000-appointment-status.js`
- `20261207000000-appointments-rename.js`
- `20261208000000-visits-structure.js`
- `20261209000000-visits-rename.js`
- `20261210000000-invoices.js`
- `20261211000000-encounters.js`
- `20261212000000-slots.js`
- `20261213000000-app-settings.js`
- `20261214000000-hospital.js`
- `20261215000000-drop-status-codes.js`
- `20261216000000-visit-feedback.js`
- `20261217000000-reschedule.js`
