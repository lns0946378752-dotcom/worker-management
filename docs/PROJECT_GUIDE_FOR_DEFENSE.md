# Hướng dẫn dự án để bảo vệ đồ án — Worker Management

> Tài liệu này mô tả theo **code hiện có trong repo**. Mục "đã kiểm chứng" chỉ ghi những gì đã được chạy thật (build, lint, unit test). Các luồng cần SQL Server thật chưa được kiểm chứng end-to-end trong lần soạn tài liệu này.
> Lưu ý: [PROJECT_VIVA_GUIDE.md](./PROJECT_VIVA_GUIDE.md) cũ vẫn mô tả mô hình tuyển dụng (Vacancy/Application) đã bị loại khỏi ứng dụng — không dùng làm nguồn chính.

## 1. Cách chạy dự án

Yêu cầu: Node.js LTS, npm, SQL Server. Chi tiết đầy đủ ở [README.md](../README.md).

```powershell
npm install                       # tại thư mục gốc (npm workspaces: backend + frontend)
Copy-Item .env.example .env       # rồi tự điền DB_*, JWT_SECRET (>= 32 ký tự), ADMIN_*
npm run seed:admin                # tạo tài khoản Admin đầu tiên
npm run dev                       # API :4000 + Web :5173
```

| Lệnh | Tác dụng |
| --- | --- |
| `npm run dev` | Chạy API (`backend/src/server.ts`) và web (Vite) |
| `npm run dev:test` | Chạy API + web trỏ vào database **test** (`WorkerManagement_Test`, cổng riêng), không đọc/sửa `.env` |
| `npm run build` / `npm run lint` | Biên dịch / kiểm tra ESLint cả hai workspace |
| `npm test` | Unit test backend + frontend (không cần database) |
| `npm run test:integration` | Test tích hợp, cần SQL Server test và `CONFIRM_TEST_DB=WorkerManagement_Test` |

- Health: `http://localhost:4000/health` · Swagger: `http://localhost:4000/api-docs`.
- Migration **không** tự chạy; phải mở file SQL trong SSMS và chạy thủ công (xem mục 7).

## 2. Cấu trúc thư mục

```text
backend/src/
  server.ts, app.ts          # entry point, lắp middleware và router
  config/                    # env, kết nối Sequelize
  routes/                    # auth, admin, worker, company (+ Swagger annotation)
  controllers/               # auth, company
  services/                  # nghiệp vụ: access-policy, admin, worker, auth, company
  middleware/                # authenticate, validate (Zod), error-handler
  models/index.ts            # Sequelize models (User, Company)
  validators/schemas.ts      # Zod schema (đăng ký, hồ sơ công nhân, ...)
  scripts/                   # seed-admin (+ bản test)
  integration/               # test tích hợp + guard chặn ghi nhầm DB
frontend/src/
  main.tsx, App.tsx          # đăng nhập/đăng ký, menu theo vai trò
  AdminPanel.tsx             # tổng quan, tài khoản & phân quyền, danh sách công nhân, nhật ký
  WorkerForm.tsx             # form tạo/sửa hồ sơ công nhân
  workerValidation.ts        # validate phía client (+ test)
  api.ts, session.ts         # Axios, type dùng chung, lưu token, chọn view theo vai trò
database/
  worker_management.sql      # schema gốc  | migrations/001, 002  | test/ schema DB test
docs/, PROJECT-TRACKING/, SKILL/, CHANGE-HISTORY/, NOP-BAI/   # tài liệu, nhật ký, bài nộp
legacy-next/                 # bản Next.js cũ, không thuộc app chạy
```

## 3. Luồng đăng ký → duyệt → phân quyền → đăng nhập

1. **Đăng ký** `POST /api/auth/register`: tài khoản mới có `status = pending`, `role = user` (`newRegistrationDefaults` trong [access-policy.ts](../backend/src/services/access-policy.ts)).
2. **Đăng nhập khi chưa duyệt** bị từ chối với thông báo tương ứng (`decideLogin`): pending / rejected / disabled. Trạng thái chỉ lộ ra sau khi mật khẩu đúng, nên email sai và mật khẩu sai trông giống nhau.
3. **Admin duyệt** ở màn "Quản lý tài khoản & phân quyền": `PATCH /api/admin/users/:id/status` (approved/rejected/disabled) và `PATCH .../role` (admin/sale/nvvp).
4. **Đăng nhập** `POST /api/auth/login` (có giới hạn tốc độ) trả JWT; `GET /api/auth/me` cho frontend biết role/status thật từ server. Role và trạng thái luôn được nạp lại từ database ở mỗi request ([auth.ts](../backend/src/middleware/auth.ts), [access-repository.ts](../backend/src/services/access-repository.ts)), không tin vào nội dung token.
5. Có chốt chặn không để mất Admin cuối cùng hoặc tự khóa mình (`guardAdminChange`).

## 4. Vai trò và quyền (nguồn: [access-policy.ts](../backend/src/services/access-policy.ts))

| Quyền | Admin | Sale | NVVP | user cũ / chưa duyệt |
| --- | :-: | :-: | :-: | :-: |
| Quản lý tài khoản, phân quyền, nhật ký, tổng quan | ✔ | ✘ | ✘ | ✘ |
| Tạo hồ sơ công nhân | ✔ | ✔ | ✔ | ✘ |
| Xem **danh sách tóm tắt** công nhân | ✔ | ✘ | Chỉ khi Admin cấp grant | ✘ |
| Xem chi tiết (CCCD, ngân hàng...), sửa, xóa mềm hồ sơ | ✔ | ✘ | ✘ | ✘ |
| Quản lý công ty (CRUD) | ✔ | ✘ | ✘ | ✘ |
| Xem danh sách công ty | đăng nhập | đăng nhập | đăng nhập | đăng nhập |

- Sale tạo hồ sơ thì hồ sơ tự gán `sale_user_id` là chính họ; NVVP luôn không có Sale; chỉ Admin được chọn Sale phụ trách (phải là Sale đã duyệt, đang hoạt động).
- Phân quyền được ép ở backend; frontend chỉ ẩn/hiện menu (`resolveView` trong [session.ts](../frontend/src/session.ts)).

## 5. Luồng tạo và quản lý hồ sơ công nhân

- **Sale / NVVP / Admin**: menu "Tạo hồ sơ công nhân" → [WorkerForm.tsx](../frontend/src/WorkerForm.tsx) → validate client ([workerValidation.ts](../frontend/src/workerValidation.ts)) → `POST /api/workers` → validate lại bằng Zod (`workerProfileSchema`) → [worker-service.ts](../backend/src/services/worker-service.ts).
- **Admin**: "Danh sách công nhân" → nút Tạo / Sửa (`GET`/`PUT /api/workers/:id`) / Xóa (xóa mềm `deleted_at`).
- 16 trường nhập: họ tên, ngày sinh (đủ 16 tuổi), điện thoại, giới tính, Sale phụ trách, trung tâm, công ty, số bảo hiểm, ghi chú bảo hiểm, CCCD (9–12 số), ngày/nơi cấp, địa chỉ thường trú, ngân hàng, số tài khoản (6–30 số), ghi chú (+ `id` khi đọc).
- Danh sách chỉ trả trường không nhạy cảm; CCCD/số tài khoản chỉ có ở chi tiết dành cho Admin.

## 6. API quan trọng và nơi triển khai

| API | Quyền | File |
| --- | --- | --- |
| `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` | công khai / đã đăng nhập | [auth-routes.ts](../backend/src/routes/auth-routes.ts), [auth-service.ts](../backend/src/services/auth-service.ts) |
| `GET /api/admin/overview`, `GET /api/admin/users`, `PATCH .../status`, `PATCH .../role`, `DELETE /users/:id`, `PUT/DELETE .../worker-list-grant`, `GET /api/admin/audit-logs` | Admin | [admin-routes.ts](../backend/src/routes/admin-routes.ts), [admin-service.ts](../backend/src/services/admin-service.ts) |
| `GET/POST /api/workers`, `GET/PUT/DELETE /api/workers/:id` | theo mục 4 | [worker-routes.ts](../backend/src/routes/worker-routes.ts), [worker-service.ts](../backend/src/services/worker-service.ts) |
| `GET /api/companies`; `POST/PUT/DELETE` | đăng nhập; Admin | [company-routes.ts](../backend/src/routes/company-routes.ts), [company-service.ts](../backend/src/services/company-service.ts) |

## 7. Database, model, migration và kiểm thử an toàn

- Model Sequelize trong [models/index.ts](../backend/src/models/index.ts) chỉ có `User`, `Company`; bảng hồ sơ công nhân, grant, audit log được truy cập bằng SQL trong service.
- [001_roles_approval.sql](../database/migrations/001_roles_approval.sql): thêm trạng thái duyệt/xóa mềm cho `users`, tạo `worker_list_grants`, `worker_profiles`, `worker_profile_files`, `audit_logs`, `manager_company_assignments`. [002_remove_manager_role.sql](../database/migrations/002_remove_manager_role.sql): bỏ vai trò manager. Backend trả 503 nếu migration chưa áp dụng.
- Bảng `vacancies`/`applications` cũ vẫn còn trong database, chưa có migration xóa.
- **Kiểm thử an toàn**: `npm test` không chạm database. Test tích hợp và `dev:test` bị chặn bởi [test-db-guard.ts](../backend/src/integration/test-db-guard.ts) / [dev-test-guard.ts](../backend/src/dev-test-guard.ts): ép tên DB `WorkerManagement_Test`, cần biến xác nhận, kiểm `DB_NAME()` trước khi ghi. Schema test: [worker_management_test_schema.sql](../database/test/worker_management_test_schema.sql). Không chạy migration trên database production khi chưa sao lưu.

## 8. Trạng thái chức năng

**Đã kiểm chứng (chạy lệnh thật):** `npm run build`, `npm run lint`, `npm test` (backend 70/70, frontend 15/15) — gồm test chính sách phân quyền, token, validator, route, `resolveView` và validate form.

**Đã viết code nhưng chưa kiểm chứng end-to-end trong lần này** (cần SQL Server): đăng ký/duyệt/đăng nhập thật, tạo/sửa/xóa hồ sơ qua giao diện, danh sách tóm tắt, nhật ký hoạt động, tổng quan. Có test tích hợp (`access.integration.test.ts`) nhưng chưa chạy lại ở đây.

**Chưa hoàn thành / hạn chế:**
- Sale/NVVP tạo xong không xem lại được hồ sơ của mình (chi tiết chỉ Admin; NVVP chỉ xem danh sách khi có grant — và giao diện hiện chỉ có trang danh sách trong khu Admin).
- Bảng `worker_profile_files` đã có trong migration nhưng chưa có chức năng tải file.
- Chưa có tìm kiếm/lọc trong danh sách công nhân; chưa có chấm công, lương, Google sign-in.
- Danh sách công ty trong form lấy tối đa 100 công ty đầu.
- Bảng tuyển dụng cũ chưa được dọn khỏi database; `PROJECT_VIVA_GUIDE.md` cũ chưa cập nhật.
- Token lưu ở storage trình duyệt (xem `session.ts`).

## 9. Nếu giảng viên hỏi … thì mở …

| Câu hỏi | Mở file |
| --- | --- |
| Hệ thống chạy từ đâu, middleware nào? | [app.ts](../backend/src/app.ts), [server.ts](../backend/src/server.ts) |
| Phân quyền Admin/Sale/NVVP quyết định ở đâu? | [access-policy.ts](../backend/src/services/access-policy.ts) + [access-policy.test.ts](../backend/src/services/access-policy.test.ts) |
| Tài khoản mới đăng ký thì sao? Tại sao chưa đăng nhập được? | [access-policy.ts](../backend/src/services/access-policy.ts) (`decideLogin`), [auth-service.ts](../backend/src/services/auth-service.ts) |
| Chỉ ẩn nút ở giao diện hay chặn thật? | [worker-routes.ts](../backend/src/routes/worker-routes.ts), [admin-routes.ts](../backend/src/routes/admin-routes.ts) |
| Mật khẩu / JWT xử lý thế nào? | [auth-core.ts](../backend/src/services/auth-core.ts), [access-token.ts](../backend/src/utils/access-token.ts), [SKILL/JWT-Authentication-Flow.md](../SKILL/JWT-Authentication-Flow.md) |
| Validate dữ liệu hồ sơ ở đâu? | [schemas.ts](../backend/src/validators/schemas.ts), [workerValidation.ts](../frontend/src/workerValidation.ts) |
| Form tạo hồ sơ hoạt động ra sao? | [WorkerForm.tsx](../frontend/src/WorkerForm.tsx), [App.tsx](../frontend/src/App.tsx) |
| Admin duyệt tài khoản, cấp quyền xem danh sách? | [AdminPanel.tsx](../frontend/src/AdminPanel.tsx), [admin-service.ts](../backend/src/services/admin-service.ts) |
| Cấu trúc bảng, quan hệ? | [001_roles_approval.sql](../database/migrations/001_roles_approval.sql), [worker_management.sql](../database/worker_management.sql) |
| Làm sao test mà không hỏng dữ liệu thật? | [test-db-guard.ts](../backend/src/integration/test-db-guard.ts), [dev-test-guard.ts](../backend/src/dev-test-guard.ts) |
| Yêu cầu/rubric của thầy, tiến độ, nhật ký AI? | [YEU-CAU-DO-AN-CUOI-KHOA.md](./YEU-CAU-DO-AN-CUOI-KHOA.md), [PROJECT-TRACKING/](../PROJECT-TRACKING/README.md), [PROMPT-LOG.md](./PROMPT-LOG.md) |
| Báo cáo/bài nộp? | [NOP-BAI/BAO-CAO-DO-AN.md](../NOP-BAI/BAO-CAO-DO-AN.md), [NOP-BAI/KICH-BAN-VIDEO.md](../NOP-BAI/KICH-BAN-VIDEO.md) |
