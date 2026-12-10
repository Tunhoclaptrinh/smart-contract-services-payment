# DEPLOY RUNBOOK — payOS QR collection (dành cho AI agent)

Đọc hết file này trước khi chạy lệnh nào. Làm đúng thứ tự. Gặp điều kiện DỪNG thì dừng và báo người phụ trách, không tự xử lý tiếp.

## 0. Phạm vi và quy tắc an toàn
- Tính năng: Payment service có kênh **PAYOS_QR** (thu tiền bằng mã QR qua payOS, `POST /v2/payment-requests`, `GET /v2/payment-requests/{id}`, webhook) bên cạnh **SIMULATOR**. payOS Payout đã **gỡ** (bản ghi cũ chỉ đọc).
- QR chỉ **thu tiền vào kênh payOS của TV5**, KHÔNG phải chi cho nhà cung cấp. Không bao giờ ghi mốc là "đã thanh toán" chỉ vì QR đã thu (không phát `payment.settled`).
- **Không bao giờ** đặt `LIVE_PAYOUT_ENABLED=true` (service từ chối khởi động). **Không** đặt `BANK_PROVIDER=PAYOS`.
- **Không** in, log, commit hay dán giá trị khóa payOS (`PAYOS_QR_API_KEY`, `PAYOS_QR_CHECKSUM_KEY`). Không commit `payos.env`.
- Không sửa/xóa dữ liệu production bằng tay. Không `docker compose down -v`. Không đụng collection `bank-transfer-intents` ngoài API.
- Mỗi lần test QR thật tốn tiền thật (số tiền của đơn). Dùng đơn 2.000đ.

## 1. Repo và nhánh
| Repo | Nhánh |
|---|---|
| smart-contract-services (gateway, events) | `feat/tv5-payos-qr` |
| smart-contract-services-payment | `feat/tv5-payos-qr` |
| smart-contract-web (frontend) | `feat/tv5-payos-qr` |
Deploy từ nhánh trên (hoặc từ main sau khi người phụ trách đã merge). Agent không tự merge.

## 2. Thay đổi cần biết
- Payment: `payos-collection-client.ts`, `payment-collections.service.ts/.controller.ts`, `payos-collection-signature.ts`; `bank-provider.ts` (cờ), `storage.ts` (index mới).
- DB: **không đổi schema SQL**. Thêm collection `payos-webhook-events` và unique index `records_payment_qr_ordercode` (tạo tự động lúc khởi động, additive). Không cần migration tay.
- Gateway: route `/api/v1/payos` → payment; `POST /api/v1/payos/webhook` là **public** (xác thực bằng HMAC payOS).
- Events: `payment.collected`, `payment.collection_failed` (chỉ audit).
- API mới (Payment): `POST|GET payment-orders/:orderId/qr-collection`, `GET .../qr-collection/mode`, `POST .../reconcile`, `POST .../cancel`, `POST /payos/webhook`. Lệnh chuyển có thêm trạng thái `COLLECTED`.
- Frontend: ô chọn kênh (Simulator / QR thật), panel QR, panel lệnh chi dạng thẻ trung tính.

## 3. Biến môi trường

### 3.1 Service `payment` — BẮT BUỘC cho QR
| Biến | Giá trị | Công dụng |
|---|---|---|
| `PAYOS_QR_ENABLED` | `choice` / `true` / `false` | Cờ chế độ. `choice`: cả Simulator và QR, người dùng chọn trên giao diện cho từng đơn (mặc định Simulator). `true`: chỉ QR (thay simulator). `false` hoặc bỏ trống: chỉ Simulator, không tạo client payOS. Giá trị khác → service từ chối khởi động. |
| `PAYOS_QR_CLIENT_ID` | secret | Client ID kênh thanh toán payOS của TV5. |
| `PAYOS_QR_API_KEY` | secret | API key kênh thanh toán (header `x-api-key`). |
| `PAYOS_QR_CHECKSUM_KEY` | secret | Checksum key: ký yêu cầu tạo link và **xác thực chữ ký** phản hồi + webhook. |
| `LIVE_PAYOUT_ENABLED` | `false` | Phải là `false`. `true` → service không khởi động. |
| `BANK_PROVIDER` | `SIMULATOR` | Với `choice`/`true`, để `SIMULATOR` (cờ quyết định). `PAYOS_QR` tương đương `PAYOS_QR_ENABLED=true`; `PAYOS` bị từ chối (`PAYOS_PAYOUT_RETIRED`). Không đặt `PAYOS_QR_ENABLED=false`/`choice` cùng `BANK_PROVIDER=PAYOS_QR`. |
Nếu thiếu 3 khóa khi QR bật (`choice`/`true`) → service dừng ngay lúc khởi động (`PAYOS_CREDENTIALS_MISSING`). Đây là hành vi đúng, không bypass.
Dự phòng: nếu `PAYOS_QR_*` trống thì dùng `PAYOS_CLIENT_ID/PAYOS_API_KEY/PAYOS_CHECKSUM_KEY`; ưu tiên `PAYOS_QR_*`.

### 3.2 Service `payment` — TUỲ CHỌN
| Biến | Mặc định | Công dụng |
|---|---|---|
| `PAYOS_RETURN_BASE_URL` | — | Origin của frontend, dùng tạo `returnUrl`/`cancelUrl` của link payOS (vd `https://app.example.com`). Nên đặt ở production. |
| `PAYOS_QR_TTL_SECONDS` | `900` | Thời hạn link QR (giây). Sau hạn link EXPIRED; tạo lại được. |
| `PAYOS_QR_WEBHOOK_URL` | — | Chỉ để ghi chú. Webhook thật phải **đăng ký trên payOS** (xem 4.6). |
| `PAYOS_BASE_URL` | `https://api-merchant.payos.vn` | Chỉ đổi khi cần proxy/sandbox. Ở `NODE_ENV=production` chỉ chấp nhận URL hợp lệ của payOS. |
| `PAYOS_ALLOW_MOCK_URL` | — | **Chỉ cho test tự động.** KHÔNG đặt ở môi trường deploy. |
| `BANK_SIMULATOR_FAILURE_RATE` | `0.30` (code) | Xác suất simulator cố ý fail. Demo/production nên `0`. |
| `BANK_SIMULATOR_DELAY_MS` | `5000` (code) | Độ trễ simulator. |

### 3.3 Service `payment` — hạ tầng sẵn có (giữ nguyên)
`SERVICE_NAME=payment`, `STORAGE_DRIVER=postgres`, `DATABASE_URL`, `PG_SCHEMA=payment`, `BUS_URL`, `JWKS_URL`/`JWT_PUBLIC_KEY`, `WEB_ORIGIN`, `EXECUTION_URL`, `DECISION_URL`, `EXECUTION_PAYMENT_KEY`. Không đổi.

### 3.4 Đã lỗi thời (có thể xóa SAU khi `grep` xác nhận không còn tham chiếu)
`LIVE_PAYOUT_MAX_AMOUNT_VND`, `LIVE_PAYOUT_DAILY_LIMIT_VND`, `BENEFICIARY_REGISTRY_FILE`, `FUNDING_SOURCES_FILE`, `DEMO_LOGIN` (cho payout). Mã payout (`payos-provider`, `live-payout-guard`) còn trong repo nhưng không còn đường chạy.

### 3.5 Gateway và Frontend
- Gateway: không có biến mới; chỉ cần `routes.json` bản mới (route `/api/v1/payos`, public webhook).
- Frontend: không có biến runtime mới. Dev: `VITE_API_PROXY` (đã có).

### 3.6 Nơi đặt
- Docker compose local: `config/payos.env` (chmod 600, **không commit**) + `config/compose.tv5-payos-qr.yaml` (đặt `PAYOS_QR_ENABLED`, `LIVE_PAYOUT_ENABLED`, `BANK_PROVIDER`, `PAYOS_RETURN_BASE_URL`, `PAYOS_QR_TTL_SECONDS`).
- Render (`render.yaml`, service `scw-payment`): thêm các khóa `PAYOS_QR_CLIENT_ID`, `PAYOS_QR_API_KEY`, `PAYOS_QR_CHECKSUM_KEY` với `sync: false` (nhập tay trên dashboard), còn lại `value`.

## 4. Các bước deploy
1. **Kiểm tra tiền điều kiện**: có 3 khóa payOS kênh thanh toán; Postgres/RabbitMQ chạy; không có `LIVE_PAYOUT_ENABLED=true` ở bất kỳ đâu (`grep -rn LIVE_PAYOUT_ENABLED` config deploy).
2. **Lấy mã**: checkout nhánh/commit ở 3 repo (mục 1). Xác nhận không có file `payos.env` trong `git status`.
3. **Test trước khi build** (dùng payOS giả, không gọi payOS thật):
   - Payment: `cd btl-backend-payment/service && npm ci && npm run build && node --test test/*.test.mjs` → kỳ vọng 0 fail (323 pass, 12 skipped tại thời điểm viết). Test có thể flake dưới tải CPU (`bank-integration`); chạy lại tuần tự nếu cần.
   - Frontend (Node 24): `cd btl-frontend && npx tsc --noEmit -p tsconfig.app.json && npx vitest run src/features/milestones` → 156 pass.
4. **Cấu hình**: tạo `payos.env` (từ `payos.env.example`) hoặc đặt secret trên Render theo mục 3. Bắt đầu với `PAYOS_QR_ENABLED=choice`.
5. **Build & chạy** (compose local, ví dụ):
   `docker compose -p <project> -f btl-backend/compose.yaml -f <override> -f config/compose.tv5-payos-qr.yaml up -d --build payment gateway`
   Rồi build/serve frontend.
   ⚠️ Nếu lệnh này **tạo lại RabbitMQ** (log "rabbitmq Recreated"), các service khác mất kết nối bus và hợp đồng mới không sang execution. Khi đó chạy `docker restart` cho `execution decision signing contract identity audit payment`, rồi kiểm tra `rabbitmqctl list_queues` có các queue `execution.contracts`, `execution.payments`… 
6. **Webhook (tuỳ chọn, cần URL công khai HTTPS)**: trên payOS dashboard đăng ký `https://<gateway-public>/api/v1/payos/webhook`. Không có webhook vẫn chạy được: giao diện và worker phục hồi tự đối soát bằng `GET /v2/payment-requests/{id}`.
7. **Xác nhận (smoke test)**:
   - `docker exec <payment> printenv PAYOS_QR_ENABLED BANK_PROVIDER LIVE_PAYOUT_ENABLED` → `choice` / `SIMULATOR` / `false` (không in 3 khóa).
   - `GET /api/v1/payment-orders/<id>/qr-collection/mode` → `{mode:"SIMULATOR", qr:true, simulator:true, supplierPayout:false}`.
   - Giao diện `/approvals/<mã hợp đồng>/1` (finance): thấy ô chọn kênh; tab QR hiện nút tạo QR + cảnh báo "không phải chi cho nhà cung cấp".
   - (Chỉ khi được phép tốn 2.000đ) tạo QR cho 1 đơn 2.000đ, quét, kỳ vọng `collectionStatus=PAID`, status `COLLECTED`, `supplierPaid=false`, và milestone **không** chuyển sang đã thanh toán.
8. **Kiểm thử cờ** (không bắt buộc): đặt `PAYOS_QR_ENABLED=false` → mode `SIMULATOR`, `POST qr-collection` trả 409 `QR_COLLECTION_DISABLED`; đặt `true` → `POST bank-transfers` trả 409 `USE_QR_COLLECTION`. Với `choice`, đơn dùng kênh nào trước thì khóa đơn đó.

## 5. Điều kiện DỪNG
- Service payment không khởi động: đọc lỗi (`PAYOS_CREDENTIALS_MISSING`, `INVALID_BANK_PROVIDER_CONFIG`, `LIVE_PAYOUT_MUST_BE_DISABLED`, `PAYOS_PAYOUT_RETIRED`), sửa cấu hình, **không** nới kiểm tra trong code.
- Có lệnh chuyển/tiền thật ngoài dự kiến, hoặc `LIVE_PAYOUT_ENABLED` khác `false`.
- Chữ ký payOS không khớp (`PAYOS_INVALID_RESPONSE_SIGNATURE`, `PAYOS_WEBHOOK_SIGNATURE_INVALID`): kiểm tra checksum key đúng kênh; không tắt xác thực.
- Đơn có cờ đối soát thủ công (số tiền lệch / thanh toán sau khi đóng): báo người phụ trách, không sửa tay.

## 6. Lỗi thường gặp
| Triệu chứng | Nguyên nhân | Xử lý |
|---|---|---|
| Simulator ra "Lệnh chi gửi ngân hàng chưa thành công" | Simulator cố ý fail 30% + trễ 5s | Đặt `BANK_SIMULATOR_FAILURE_RATE=0`; đơn đã FAILED không dùng lại, tạo đơn mới |
| `QR_COLLECTION_DISABLED` | `PAYOS_QR_ENABLED` là `false`/trống | Đặt `choice` hoặc `true`, khởi động lại payment |
| `USE_QR_COLLECTION` | Chế độ `true` (chỉ QR) | Dùng `choice` nếu muốn có cả simulator |
| `BANK_PROVIDER_MISMATCH`/`TRANSFER_EXISTS` | Đơn đã dùng kênh kia | Dùng đơn khác |
| `PAYOS_ERROR_101` khi GET | Link chưa/không còn tồn tại | Hệ thống coi là không tìm thấy; tạo lại link |
| Hợp đồng mới không tạo mốc | RabbitMQ bị tạo lại | Restart các service (bước 5) |

## 7. Rollback
1. Đặt `PAYOS_QR_ENABLED=false` (hoặc bỏ biến) và khởi động lại payment → chỉ còn Simulator; các lệnh QR đã tạo vẫn **đọc được**, không mất dữ liệu.
2. Nếu cần quay lại hẳn mã cũ: deploy lại commit trước. Collection `payos-webhook-events` và index mới vô hại, không cần xóa.
3. Không xóa bản ghi `bank-transfer-intents` (kể cả loại PAYOS cũ — chỉ đọc).

## 8. Tham chiếu
`service/SERVICE.md` (mục QR), `service/openapi.yaml`, `service/CHANGELOG.md`, `service/test/payos-qr.test.mjs` (19 test, payOS giả).
