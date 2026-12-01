# Changelog — payment

Thay đổi của service này; mới nhất ở trên. `CHANGELOG.md` ở gốc repo là của phần nền (kéo từ repo
cha), không ghi vào đó để khỏi xung đột khi đồng bộ.

- **feat(payment): VND payment orders and idempotency** — `POST /payment-orders` (chỉ nhận `milestoneId`, `Idempotency-Key`), `GET /payment-orders`, `GET /payment-orders/{id}`; tiền là chuỗi đồng; phạm vi bản ghi theo tổ chức bên mua; index duy nhất theo mốc; sự kiện `payment.order_created`. Nguồn mốc được chi (execution, decision) chưa nối: triển khai trả `503 UPSTREAM_UNAVAILABLE`.
