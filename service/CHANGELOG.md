# Changelog — payment

Thay đổi của service này; mới nhất ở trên. `CHANGELOG.md` ở gốc repo là của phần nền (kéo từ repo
cha), không ghi vào đó để khỏi xung đột khi đồng bộ.

- **fix(payment): refuse oversized amounts and unusable milestone ids** — số tiền từ nguồn không quá `MAX_CONTRACT_VND`, xét độ dài trước khi chuyển đổi; `milestoneId` không rỗng, không khoảng trắng đầu cuối, tối đa 2000 byte (bỏ giới hạn 60), không NUL hay surrogate lẻ (trước đây gây 500).
- **fix(payment): bind idempotency keys to the organization and validate members** — khoá `Idempotency-Key` gắn với tổ chức và người gọi; trả lại kết quả cũ chỉ khi còn đọc được lệnh (`404 RECORD_NOT_FOUND`); `members` từ nguồn phải là danh sách không rỗng, đúng kiểu `userId`, `side`, `duty` (`502 UPSTREAM_ERROR`).
- **feat(payment): VND payment orders and idempotency** — `POST /payment-orders` (chỉ nhận `milestoneId`, `Idempotency-Key`), `GET /payment-orders`, `GET /payment-orders/{id}`; tiền là chuỗi đồng; phạm vi bản ghi theo tổ chức bên mua; index duy nhất theo mốc; sự kiện `payment.order_created`. Nguồn mốc được chi (execution, decision) chưa nối: triển khai trả `503 UPSTREAM_UNAVAILABLE`.
