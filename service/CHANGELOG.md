# Changelog — payment

Thay đổi của service này; mới nhất ở trên. `CHANGELOG.md` ở gốc repo là của phần nền (kéo từ repo
cha), không ghi vào đó để khỏi xung đột khi đồng bộ.

- **fix(payment): refuse oversized amounts and unusable milestone ids** — số tiền từ nguồn không quá `MAX_CONTRACT_VND`, xét độ dài trước khi chuyển đổi; `milestoneId` không rỗng, không khoảng trắng đầu cuối, tối đa 2000 byte (bỏ giới hạn 60), không NUL hay surrogate lẻ (trước đây gây 500).
- **fix(payment): bind idempotency keys to the organization and validate members** — khoá `Idempotency-Key` gắn với tổ chức và người gọi; trả lại kết quả cũ chỉ khi còn đọc được lệnh (`404 RECORD_NOT_FOUND`); `members` từ nguồn phải là danh sách không rỗng, đúng kiểu `userId`, `side`, `duty` (`502 UPSTREAM_ERROR`).
- **feat(payment): VND payment orders and idempotency** — `POST /payment-orders` (chỉ nhận `milestoneId`, `Idempotency-Key`), `GET /payment-orders`, `GET /payment-orders/{id}`; tiền là chuỗi đồng; phạm vi bản ghi theo tổ chức bên mua; index duy nhất theo mốc; sự kiện `payment.order_created`. Nguồn mốc được chi (execution, decision) chưa nối: triển khai trả `503 UPSTREAM_UNAVAILABLE`.

## 2026-12-03 — Chuẩn bị tích hợp Decision

- Thêm DecisionReader dùng ServiceClient, DECISION_URL, Bearer token và request ID; chỉ GET kết quả đã lưu.
- Kiểm ID mốc/hợp đồng/evaluation, tiền nguyên đồng, hash và quyết định trả tiền; xử lý 4xx và lỗi 502/503/504.
- Thêm test HTTP adapter; giữ nguồn tạo lệnh bị khóa vì chưa có hợp đồng reservation/bù trừ Execution.
- Ghi yêu cầu phối hợp TV4 và báo cáo TV5; không thay engine, chassis hoặc bật cờ frontend.
