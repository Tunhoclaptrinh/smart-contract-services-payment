# Báo cáo thí nghiệm F2 Resilience — TV5 Phase 2.21

- **Run ID**: `f2-phase221-1796756333517`
- **Nhánh / Commit**: `feat/tv5-payment-f2-experiments` (`9be0eae20df3a74a2615cf80fe3e78d107c06cbb`)
- **Thời gian thực thi**: `2026-12-08T18:54:53.572Z` → `2026-12-08T18:58:53.517Z`
- **Môi trường**: Node `v24.22.3` (`darwin/arm64`), PostgreSQL `17.6` (container cô lập `127.0.0.1:55432`), RabbitMQ `3.13` (container cô lập `127.0.0.1:55672`), `BANK_PROVIDER=SIMULATOR`, `LIVE_PAYOUT_ENABLED=false`.
- **Dữ liệu gốc**:
  - [metrics.json](file:///Users/nguyentrongtruong/Documents/btl/worktrees/tv5-payment-f2-experiments/service/integration/f2-results-phase221/metrics.json)
  - [metrics.csv](file:///Users/nguyentrongtruong/Documents/btl/worktrees/tv5-payment-f2-experiments/service/integration/f2-results-phase221/metrics.csv)
  - [metrics.md](file:///Users/nguyentrongtruong/Documents/btl/worktrees/tv5-payment-f2-experiments/service/integration/f2-results-phase221/metrics.md)
  - [raw-results.csv](file:///Users/nguyentrongtruong/Documents/btl/worktrees/tv5-payment-f2-experiments/service/integration/f2-results-phase221/raw-results.csv)

> [!NOTE]
> Báo cáo này ghi nhận **kết quả thực nghiệm chính thức Phase 2.21** chạy trên PostgreSQL thật, RabbitMQ thật, NestJS Payment Service thật và Bank Simulator thật, tách biệt hoàn toàn với kết quả chuẩn bị trước đây của Phase 2.11 tại `service/integration/f2-results/`.

---

## 1. Phương pháp thí nghiệm và ranh giới tích hợp

### 1.1 Mục tiêu
Đánh giá định lượng khả năng chịu lỗi (resilience), tính nhất quán dữ liệu (no duplicate payments / no duplicate settlements), phục hồi sau sự cố (crash recovery, outbox recovery) và bảo vệ tài nguyên (circuit breaker, bulkhead, idempotency) của luồng **S4 Payment + Bank Transfer** theo kịch bản **F2**.

### 1.2 Ranh giới tích hợp và an toàn
- **Thành phần chạy thật (isolated)**:
  - **Payment Service** (`startPaymentService`): `PaymentOrdersService`, `BankTransfersService`, `PaymentRecoveryWorker`, `OutboxRelay`, `IdempotencyStore`.
  - **PostgreSQL 17.6** (container riêng `f2-phase221-postgres`, cổng `55432`, schema riêng cho từng thí nghiệm).
  - **RabbitMQ 3.13** (container riêng `f2-phase221-rabbitmq`, cổng `55672`, queue riêng cho Audit-style consumer).
  - **Bank Simulator** (`service/dist/bank-simulator/main.js`, bind `127.0.0.1`, hỗ trợ cả `memory` và `postgres` ở schema riêng).
- **Thành phần mock (HTTP stand-in loopback)**:
  - **Execution S4 & Decision Evaluation**: stand-in HTTP cục bộ triển khai đúng hợp đồng `GET /milestones/:id`, `GET /executions/:contractId`, `GET /milestones/:id/payment-eligibility`, `GET /executions/:contractId/members`, `GET /evaluations/:evaluationId`, `PUT/GET /milestones/:id/payment-reservations/:reservationId`, `confirmation`, `cancellation` (với `sealDecision` SHA-256 và `x-payment-key`).
- **An toàn tài chính**: `BANK_PROVIDER=SIMULATOR`, `LIVE_PAYOUT_ENABLED=false`; không dùng thông tin payOS thật, không gọi API ngân hàng thật, không sửa container dùng chung của dự án.

---

## 2. Kiến trúc hệ thống và cơ chế resilience

```mermaid
flowchart LR
  Caller["Finance Approver / Harness"] -->|POST /payment-orders + Idempotency-Key| Pay["Payment Service (NestJS)"]
  Pay -->|S4 Reserve & Pin Check| Up["Execution & Decision Stand-in"]
  Pay -->|Persist Order + Intent + Outbox| PG[("PostgreSQL 17.6 Isolated")]
  Pay -->|"BankClient (Timeout 3s, Breaker 5/10s, Bulkhead 5)"| Sim["Bank Simulator (Delay / Failure Seed)"]
  Pay -->|PaymentRecoveryWorker| PG
  Pay -->|OutboxRelay| MQ[("RabbitMQ 3.13 Isolated")]
  MQ -->|payment.settled / payment.failed| Audit["Idempotent Consumer (UUID Dedup)"]
```

---

## 3. Cấu hình thực nghiệm

| Tham số | Giá trị | Ghi chú |
| --- | --- | --- |
| `BANK_PROVIDER` / `LIVE_PAYOUT_ENABLED` | `SIMULATOR` / `false` | Không phát sinh giao dịch thật |
| `BankClient.timeoutMs` | `3000 ms` | Ngắt request phía client sau 3 giây |
| `BankClient.breaker` | `5` lỗi / `10000 ms` window / `10000 ms` open | Chỉ tính lỗi hạ tầng/timeout, không tính lỗi nghiệp vụ `FAILED` |
| `BankClient.maxConcurrent` | `5` | Bulkhead giới hạn số request đồng thời tới ngân hàng |
| `BankSimulator` F2 mặc định | `delayMs = 5000`, `failureRate = 0.30` | Dùng seed cố định theo từng kịch bản (`tv5-f2-phase221-*`) |
| `PaymentRecoveryWorker` | `interval = 1000 ms`, `baseBackoff = 2000 ms`, `maxBackoff = 5000 ms`, `maxAttempts = 12` (F2.3b) | Đảm bảo backoff vượt qua thời gian mở breaker `10000 ms` |

---

## 4. Kết quả đo thực tế (F2.1 – F2.9)

### 4.1 Bảng tổng hợp toàn bộ thí nghiệm

| Thí nghiệm | Kịch bản | Mẫu | Thành công | Thất bại | Chi trùng (`duplicateSettlements`) | Độ trễ TB / Giá trị chính | Trạng thái |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| **F2.1** | Baseline (`0 ms`, `0%`) | 100 | 100 | 0 | 0 | `322.12 ms` (p95: `389.36 ms`) | **PASS** |
| **F2.2** | Bank Failure `30%` (3 lần chạy) | 300 | 216 | 84 | 0 | `320.95 ms` (observed fail: `28.0%`) | **PASS** |
| **F2.3a** | Slow Bank (`5000 ms`, `0%`) | 10 | 10 (đối soát) | 0 | 0 | `3396.50 ms` call đầu; `2481.76 ms` đối soát | **PASS** |
| **F2.3b** | **Kịch bản bắt buộc** (`5000 ms` + `30%`) | 20 | 15 `SETTLED` | 5 `FAILED` | 0 | `3747.30 ms` call đầu; `2473.99 ms` worker phục hồi | **PASS** |
| **F2.4** | Retry & Lookup-Before-Retry | 2 | 2 | 0 | 0 | `67.06 ms` (503 tạm) / `81.81 ms` (mơ hồ) | **PASS** |
| **F2.5** | Circuit Breaker (`5` lỗi, `10000 ms` open) | 9 | 1 probe OK | 5 lỗi kích mở | 0 | Thời gian mở đo được: `10017.15 ms` | **PASS** |
| **F2.6** | Bulkhead (`maxConcurrent = 5`) | 86 | 21 nhận | 65 từ chối | 0 | Max concurrent tới bank: `5` | **PASS** |
| **F2.7** | Idempotency (`5`, `10`, `50` + conflict) | 68 | 3 order | 0 (3 `422`) | 0 | `1` order, `1` intent, `1` event/key | **PASS** |
| **F2.8** | Crash Recovery (PG Simulator + Restart) | 1 | 1 | 0 | 0 | Thời gian phục hồi: `483.21 ms` | **PASS** |
| **F2.9** | RabbitMQ Outage & Outbox Recovery | 1 | 1 | 0 | 0 | `1` event giữ lại, `0` mất, `1` thông báo | **PASS** |

### 4.2 Chi tiết từng thí nghiệm

#### F2.1 — Baseline (`0 ms`, `0%`, 100 request S4)
- **Tổng request**: `100` S4 (`POST /payment-orders` + `POST /bank-transfers`).
- **Kết quả**: `100` PaymentOrder, `100` BankTransferIntent, `100` `SETTLED`, `0` `FAILED`, `0` chi trùng, `200` sự kiện outbox (`payment.order_created` + `payment.settled`).
- **Độ trễ**: `min = 41.16 ms`, `mean = 322.12 ms`, `p50 = 348.81 ms`, `p95 = 389.36 ms`, `p99 = 397.86 ms`, `max = 411.82 ms`.
- **Thông lượng**: `3.10 req/s` (tổng thời gian `32221.73 ms`).

#### F2.2 — Bank Failure `30%` (3 lần chạy độc lập, tổng 300 giao dịch)
Không ép mẫu về đúng 30%; tỷ lệ lỗi thực tế theo từng seed ngẫu nhiên:

| Lần chạy | Seed | Mẫu | Thành công (`SETTLED`) | Thất bại (`FAILED`) | Tỷ lệ lỗi đo được | Chi trùng | Outbox (`settled` / `failed`) | Mean / p95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Run 1 | `tv5-f2-phase221-f2.2-run1` | 100 | 74 | 26 | `26.0%` | 0 | `74` / `26` | `320.95` / `386.89` |
| Run 2 | `tv5-f2-phase221-f2.2-run2` | 100 | 74 | 26 | `26.0%` | 0 | `74` / `26` | `318.97` / `386.71` |
| Run 3 | `tv5-f2-phase221-f2.2-run3` | 100 | 68 | 32 | `32.0%` | 0 | `68` / `32` | `319.64` / `391.37` |
| **Tổng hợp** | — | **300** | **216** | **84** | **`28.0%`** | **0** | **`216` / `84`** | — |

#### F2.3 — Slow Bank (`5000 ms`, timeout `3000 ms`) & Kịch bản bắt buộc (`5000 ms` + `30%`)
1. **Slow Bank đơn thuần (`5000 ms`, `0%` lỗi, `10` giao dịch)**:
   - Tất cả `10/10` lời gọi đầu bị `504` client timeout (`mean = 3396.50 ms`, `p50 = 3212.28 ms`, `p95 = 3611.85 ms`).
   - Toàn bộ `10/10` chuyển sang `PROCESSING` và được đối soát thành `SETTLED` (`mean = 2481.76 ms`, `max = 10254.11 ms` do breaker mở sau batch đầu gồm 5 timeout).
   - `uniqueBankTransfers = 10`, `duplicateTransfersCreated = 0`, `duplicateSettlements = 0`.
2. **Kịch bản bắt buộc F2 (`5000 ms` delay + `30%` failure rate, `20` giao dịch S4)**:
   - Tất cả `20/20` lời gọi đầu timeout ở phía client (`clientTimeouts = 20`, `mean = 3747.30 ms`, `p95 = 4263.60 ms`) và giữ nguyên intent `PROCESSING` (không nhầm lẫn client timeout với lỗi ngân hàng `FAILED`).
   - `PaymentRecoveryWorker` tự động đối soát toàn bộ `20/20` lệnh trong `2473.99 ms` sau batch cuối: **`15` `SETTLED`**, **`5` `FAILED`** (tỷ lệ lỗi ngân hàng quan sát được `25.0%`), **`0` chi trùng** (`uniqueBankTransfers = 20`, `duplicatePayments = 0`, `duplicateSettlements = 0`).

#### F2.4 — Retry an toàn & Lookup-Before-Retry
- **Nhánh A (503 tạm thời trước khi ngân hàng ghi nhận)**: `POST /bank-transfers/retry` thực hiện `GET /by-idempotency-key/{key}` → nhận `404` → mới gửi lại `POST` cùng `idempotencyKey` và `provider = "SIMULATOR"` → `SETTLED` trong `67.06 ms`.
- **Nhánh B (503 mơ hồ sau khi ngân hàng đã `SETTLED`)**: `POST /bank-transfers/retry` gọi `GET` → thấy `SETTLED` → đồng bộ trạng thái ngay **không gửi `POST` lần 2** (`totalPostAttempts = 3` cho cả 2 case, không phát sinh `POST` thứ 4) trong `81.81 ms`.
- **Chặn retry terminal**: Gọi `retry` trên lệnh đã `SETTLED` bị từ chối với HTTP `409`.

#### F2.5 — Circuit Breaker (`5` lỗi / `10000 ms` / mở `10000 ms`)
- Gửi `6` lệnh trả về `FAILED` (lỗi nghiệp vụ): breaker giữ nguyên `CLOSED`.
- Tiêm `5` lỗi hạ tầng `503`: breaker chuyển `CLOSED → OPEN` đúng sau request thứ 5 (`requestsBeforeOpening = 5`).
- Trong trạng thái `OPEN`: `3/3` request bị chặn ngay tại client (`UPSTREAM_CIRCUIT_OPEN`), `0` request lọt tới server khi `OPEN`.
- Thời gian mở thực tế: **`10017.15 ms`** (so với cấu hình `10000 ms`), sau đó chuyển `HALF_OPEN` → nhận 1 probe thành công (`3.56 ms`) → chuyển `CLOSED`.

#### F2.6 — Bulkhead (`maxConcurrent = 5`)

| Mức đồng thời | Giới hạn cấu hình | Được nhận | Bị từ chối (`UPSTREAM_BUSY`) | Đồng thời tối đa tới upstream | Độ trễ TB (ms) | p95 (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 5 | 1 | 0 | 1 | `354.97` | `354.97` |
| 5 | 5 | 5 | 0 | 5 | `357.30` | `357.76` |
| 10 | 5 | 5 | 5 | 5 | `178.44` | `356.85` |
| 20 | 5 | 5 | 15 | 5 | `89.39` | `356.31` |
| 50 | 5 | 5 | 45 | 5 | `36.01` | `354.75` |

#### F2.7 — Idempotency với PostgreSQL thật
- `5` request trùng đồng thời: `1` HTTP `201`, `4` HTTP `409` (đang xử lý); DB lưu đúng `1` Order, `1` TransferIntent, `1` event `payment.settled`.
- `10` request trùng đồng thời: `1` HTTP `201`, `9` HTTP `409`; DB lưu đúng `1` Order, `1` TransferIntent, `1` event.
- `50` request trùng đồng thời: `1` HTTP `201`, `49` HTTP `409`; DB lưu đúng `1` Order, `1` TransferIntent, `1` event.
- Cùng `Idempotency-Key` nhưng đổi `milestoneId`: bị từ chối nhất quán với HTTP **`422`**.
- Tổng `simulatorUniqueTransfers = 3`, `simulatorDuplicateSettlements = 0`.

#### F2.8 — Crash Recovery (PostgreSQL Bank Simulator + Payment Restart)
- Kịch bản: Client timeout ở `300 ms` trong khi Bank Simulator (lưu PostgreSQL) mất `1200 ms` để chuyển `SETTLED`; Payment tắt đột ngột trước khi lưu kết quả.
- Sau restart cả Payment Service và Bank Simulator:
  - `pendingBeforeRestartRecovery = 1`
  - `PaymentRecoveryWorker` đối soát thành công trong **`483.21 ms`**
  - `pendingAfterRecovery = 0`, `finalTransferStatus = "SETTLED"`, `uniqueTransferIntents = 1`, `settledOutboxEvents = 1`.

#### F2.9 — RabbitMQ Downtime & Outbox Recovery
- Dừng container `f2-phase221-rabbitmq` trong khi giao dịch diễn ra:
  - Giao dịch vẫn lưu `SETTLED` bền vững trong PostgreSQL; `outbox` giữ nguyên `1` sự kiện chưa phát (`c3258ee0-4c72-4448-8699-9061885e9679`).
- Khởi động lại RabbitMQ và chạy `OutboxRelay.tick()`:
  - `unpublishedOutboxAfterRecovery = 0`.
  - Mô phỏng broker gửi lặp lại cùng envelope (`brokerDeliveriesObserved = 2`): consumer khử trùng theo UUID sự kiện, chỉ tạo **`1` thông báo logic duy nhất**.

---

## 5. Biểu đồ trực quan

```mermaid
xychart-beta
  title "Bulkhead Admission vs Rejection (maxConcurrent = 5)"
  x-axis ["c=1", "c=5", "c=10", "c=20", "c=50"]
  y-axis "Requests" 0 --> 50
  bar [1, 5, 5, 5, 5]
  bar [0, 0, 5, 15, 45]
```

```mermaid
xychart-beta
  title "Latency Mean vs p95 Across Key Scenarios (ms)"
  x-axis ["F2.1 Base", "F2.2 Fail30", "F2.3a Slow", "F2.3b Combined"]
  y-axis "Latency (ms)" 0 --> 4500
  bar [322.12, 320.95, 3396.5, 3747.3]
  bar [389.36, 386.89, 3611.85, 4263.6]
```

---

## 6. So sánh Baseline và Kịch bản lỗi

- **Baseline (`F2.1`)** đạt `322.12 ms` trung bình (`p95 = 389.36 ms`) với `100%` thành công.
- Khi **ngân hàng chậm `5000 ms` (`F2.3a/b`)**, client timeout `3000 ms` bảo vệ luồng gọi HTTP không treo vô hạn (`p95 = 4263.60 ms`), trả về trạng thái xử lý bất đồng bộ (`504` / `PROCESSING`) và giao việc hoàn tất cho `reconcile` / `PaymentRecoveryWorker` mà **không tạo giao dịch trùng**.
- Khi **ngân hàng lỗi `30%` (`F2.2`, `F2.3b`)**, lỗi nghiệp vụ `FAILED` được phản ánh chính xác và phát `payment.failed`, không làm ngắt mạch `Circuit Breaker` vốn chỉ dành cho lỗi hạ tầng/timeout (`F2.5`).

---

## 7. Đánh giá đạt / chưa đạt và giới hạn

- **Đánh giá**: **ĐẠT (9/9 thí nghiệm PASS)**; toàn bộ mục tiêu an toàn tài chính (`0` duplicate settlements, `0` unsafe POST retries, `0` lost terminal states, `0` lost outbox events) đều được kiểm chứng định lượng.
- **Giới hạn**:
  - Upstream `Execution` và `Decision` được thay bằng stand-in HTTP cục bộ triển khai đúng hợp đồng S4 (không chạy kèm container `execution`/`decision` thật trong harness này).
  - `BankSimulator` mô phỏng độ trễ và tỷ lệ lỗi có seed, không gọi API `payOS` thật (`LIVE_PAYOUT_ENABLED=false`).
  - Trong `metrics.json` mục `f25CircuitBreaker`, trường `upstreamRequestsWhileOpen: 1` được ghi nhận sau bước probe `HALF_OPEN` (thực tế `0` request lọt tới server trong pha `OPEN`, đã được assert trực tiếp trong harness).

---

## 8. Lệnh tái lập và hướng dẫn demo bảo vệ

### 8.1 Khởi tạo hạ tầng cô lập & chạy lại F2
```bash
docker run -d --name f2-phase221-postgres \
  -e POSTGRES_USER=f2test -e POSTGRES_PASSWORD=f2test-pass -e POSTGRES_DB=f2_payment_test \
  -p 127.0.0.1:55432:5432 postgres:17.6

docker run -d --name f2-phase221-rabbitmq \
  -p 127.0.0.1:55672:5672 -p 127.0.0.1:55673:15672 rabbitmq:3.13-management

pnpm build
node service/integration/f2-harness.mjs
```

### 8.2 Trình tự demo khi bảo vệ đồ án
1. Mở [metrics.md](file:///Users/nguyentrongtruong/Documents/btl/worktrees/tv5-payment-f2-experiments/service/integration/f2-results-phase221/metrics.md) và [metrics.json](file:///Users/nguyentrongtruong/Documents/btl/worktrees/tv5-payment-f2-experiments/service/integration/f2-results-phase221/metrics.json) để trình bày bảng tổng hợp F2.1–F2.9.
2. Chạy `node service/integration/f2-harness.mjs` trực tiếp để chứng minh các kịch bản S4 + `5000 ms` + `30%` lỗi, Circuit Breaker `10 s`, Bulkhead `5`, Crash Recovery với PostgreSQL và Outbox với RabbitMQ đều tái lập được từ đầu đến cuối.
3. Đối chiếu [raw-results.csv](file:///Users/nguyentrongtruong/Documents/btl/worktrees/tv5-payment-f2-experiments/service/integration/f2-results-phase221/raw-results.csv) cho từng request riêng lẻ.
