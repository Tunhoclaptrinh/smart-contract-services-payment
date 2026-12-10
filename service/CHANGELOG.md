# Changelog — payment

Thay đổi của service này; mới nhất ở trên. `CHANGELOG.md` ở gốc repo là của phần nền (kéo từ repo
cha), không ghi vào đó để khỏi xung đột khi đồng bộ.

## 2026-12-10 — Phase 2.26: payOS QR (thu tiền) thay payOS Payout

- Thêm provider `PAYOS_QR` (`BANK_PROVIDER=PAYOS_QR`): tạo payment link qua `POST /v2/payment-requests`,
  đối soát `GET /v2/payment-requests/{id}`, hủy, webhook `POST /api/v1/payos/webhook` (công khai, xác
  thực bằng HMAC trên `data`). Khóa kênh thanh toán đọc từ `PAYOS_QR_*` (rơi về `PAYOS_*`).
- **Thu tiền QR không phải chi cho nhà cung cấp.** QR đã trả → intent `COLLECTED` (không phải
  `SETTLED`), sự kiện `payment.collected` (chỉ audit); không bao giờ phát `payment.settled`, không
  hoàn tất mốc. PaymentOrder vẫn `APPROVED`. Mọi view có `supplierPaid:false`.
- Endpoint mới: `/payment-orders/{id}/qr-collection` (POST tạo/phát lại, GET, `/reconcile`, `/cancel`,
  `/mode`). QR hết hạn/đã hủy được thay bằng QR mới trên cùng intent (orderCode mới, giữ
  `previousOrderCodes`). Webhook chống trùng bằng `payos-webhook-events` (khóa
  orderCode+paymentLinkId+reference+amount); số tiền lệch → `manualReconciliationRequired`, không bao giờ `COLLECTED`.
- `RecoveryWorker` đối soát intent `PAYOS_QR` đang chờ bằng GET; hết hạn → `FAILED` + `payment.collection_failed`.
- Payout payOS đã nghỉ hưu: `BANK_PROVIDER=PAYOS` không khởi động (`PAYOS_PAYOUT_RETIRED`);
  `LIVE_PAYOUT_ENABLED=true` bị từ chối. Bản ghi cũ `provider:"PAYOS"` chỉ đọc
  (`LEGACY_PAYOUT_READ_ONLY` cho mọi thao tác ghi). `POST bank-transfers` ở chế độ QR → `USE_QR_COLLECTION`.
- Chỉ mục duy nhất `records_payment_qr_ordercode` trên `bank-transfer-intents.orderCode` (thêm, không đổi dữ liệu cũ).
- **Cờ bật QR thật:** `PAYOS_QR_ENABLED=true` → thu tiền bằng QR payOS thay cho simulator (tương đương
  `BANK_PROVIDER=PAYOS_QR`); `false` hoặc không đặt → chỉ simulator. Hai cách đặt phải khớp
  (`BANK_PROVIDER=PAYOS_QR` + `PAYOS_QR_ENABLED=false` hoặc giá trị lạ → không khởi động). Bật mà thiếu
  khóa payOS → không khởi động. Mọi lệnh chi trong môi trường đó dùng cùng một chế độ; cờ tắt thì endpoint
  QR và webhook trả `QR_COLLECTION_DISABLED`. `/qr-collection/mode` trả `{mode, qr, simulator}`.
- Test: `payos-qr.test.mjs` (18 test, payOS giả cục bộ); 5 test payout cũ chuyển sang `skip` có lý do.

## 2026-12-08 — Phase 2.18 (Hardening): Live Provider SDK Comparison & Signature Verification

- Sửa `PayOSClient.getAccountBalance()` hỗ trợ `balance` dạng chuỗi số nguyên chuẩn payOS
  (`"18000"`, `PayoutAccountInfo.balance: string` trong `@payos/node`) lẫn số nguyên an toàn,
  kèm kiểm tra nghiêm ngặt (chặn rỗng/chữ/âm/số thập phân/vượt `MAX_SAFE_INTEGER`) và luôn xác
  minh chữ ký `x-signature` trên dữ liệu gốc trước khi chuẩn hóa.
- Bổ sung báo cáo theo từng bước (`BALANCE CHECK`, `PAYOUT LOOKUP BY ID`, `PAYOUT LOOKUP BY REFERENCE`,
  `STATUS MAPPING`) trong `service/scripts/verify-payos-readonly.mjs` với thông báo lỗi đã sanitize.
- Ghi nhận kết quả chủ dự án chạy `verify-payos-readonly.mjs` trên production (read-only,
  `LIVE_PAYOUT_ENABLED=false`, không tạo payout mới): `BALANCE CHECK: PASS (18000 VND)`,
  `PAYOUT LOOKUP BY ID: PASS`, `PAYOUT LOOKUP BY REFERENCE: PASS`, `STATUS MAPPING: PASS`,
  `RESPONSE SIGNATURE: PASS`, `TRANSACTION STATE: SUCCEEDED`, `INTERNAL STATUS: SETTLED`,
  `AMOUNT: 2000 VND`; đồng thời chạy thông toàn bộ test PostgreSQL và RabbitMQ trên hạ tầng cô lập.

- Sửa `PayOSClient` kiểm tra chữ ký phản hồi qua HTTP header `x-signature` trên `data` (khớp
  `@payos/node`, thay vì đọc `json.signature`), bắt buộc có chữ ký hợp lệ cho các endpoint payout
  và balance (`PAYOS_MISSING_RESPONSE_SIGNATURE`, `PAYOS_INVALID_RESPONSE_SIGNATURE`).
- Phân tách rõ lỗi HTTP/transport (401, 403 IP whitelist, 404, 429, 5xx / Cloudflare HTML) và lỗi
  nghiệp vụ HTTP 200 (vd `code: "607"` -> `PAYOS_ERROR_607`, không coi HTTP 200 là chi thành công).
- Củng cố `mapPayOSPayoutToInternal`: phát hiện trùng `referenceId` (`PAYOS_DUPLICATE_MATCHING_TRANSACTIONS`
  / `PAYOS_DUPLICATE_MATCHING_PAYOUTS`), chỉ ánh xạ `SETTLED` khi `approvalState === "COMPLETED"`
  và `transactions[].state === "SUCCEEDED"`, giữ `PROCESSING` khi trạng thái mâu thuẫn, xử lý tường
  minh `RECEIVED`, `PROCESSING`, `ON_HOLD`, `CANCELLED`, `REVERSED`, `FAILED`.
- Thêm script kiểm chứng read-only `service/scripts/verify-payos-readonly.mjs` (không gọi `createPayout`,
  giữ `LIVE_PAYOUT_ENABLED=false`) và mở rộng `service/test/payos-integration.test.mjs`.

## 2026-12-08 — Phase 2.18: Real Bank Provider Integration (payOS Payout API v1)

- Tích hợp `PayOSBankProvider`, `PayOSClient` và ký HMAC-SHA256 (`payos-signature.ts`) cho payOS
  Payout API v1 (`https://api-merchant.payos.vn`, `redirect: "error"`, timeout, breaker, bulkhead).
- Thêm `BeneficiaryDirectory` / `BeneficiarySnapshot` bất biến (mặc định fail-closed
  `UnavailableBeneficiaryDirectory`), masking số tài khoản và chặn rò rỉ ra event/audit.
- Thêm `live-payout-guard.ts`: mặc định `BANK_PROVIDER=SIMULATOR` và `LIVE_PAYOUT_ENABLED=false`;
  yêu cầu credentials thật, S4 `CONFIRMED`, pinned Decision, chống demo/mock, hạn mức theo lệnh
  (`LIVE_PAYOUT_MAX_AMOUNT_VND`) và hạn mức ngày atomic (`LIVE_PAYOUT_DAILY_LIMIT_VND`).
- Ánh xạ chặt `approvalState` + `transactions[].state` sang `PENDING`/`PROCESSING`/`SETTLED`/`FAILED`;
  giữ non-terminal với trạng thái lạ hoặc `approvalState` chỉ duyệt, và không tự gửi lại khi lookup
  404 sau `attempts > 0` (chờ đối soát hoặc `MANUAL_RECONCILIATION_REQUIRED`).
- Bổ sung bộ test mock HTTP payOS (`service/test/payos-integration.test.mjs`) kiểm 30 kịch bản.

## 2026-12-08 — Phase 2.17: Payment Recovery & Durability

- Thêm `PostgresBankSimulatorRepository` (schema riêng `bank_simulator`, unique constraint trên
  `idempotency_key` và `order_id`, giữ giao dịch qua restart, từ chối trùng key khác body, không
  fallback sang memory khi PostgreSQL lỗi) và giữ `MemoryBankSimulatorRepository` cho unit test.
- Tách `BankProvider` abstraction (`SimulatorBankProvider`, mặc định `BANK_PROVIDER=SIMULATOR` và
  `LIVE_PAYOUT_ENABLED=false`), khóa `provider` trên `TransferIntent` và chuẩn bị điểm mở rộng cho
  `PayOSBankProvider` ở Phase 2.18 (không viết adapter payOS hay kết nối ngân hàng thật).
- Thêm `PaymentRecoveryWorker` với persistent recovery state, exponential backoff, retry có giới
  hạn, lease lock chống worker trùng, phục hồi stale lock sau restart, tra cứu trước khi gửi lại và
  chuyển `MANUAL_RECONCILIATION_REQUIRED` khi hết retry (không tự đánh dấu `FAILED`, không lưu JWT).
- Bổ sung bộ test crash recovery, PostgreSQL rollback, RabbitMQ disconnect, OutboxRelay restart,
  concurrent reconciliation/transfer, stale lock, terminal replay, notification dedup và tenant
  isolation.

## 2026-12-08 — Phase 2.16: settlement events và notification

- Cố định recipientIds của Finance Approver đã xác thực trong transfer intent lúc gửi; không lấy
  toàn bộ contract members, request body hoặc organizationId. Intent cũ backfill từ actor dispatch.
- Giữ nguyên envelope v1 và payload đã chốt của `payment.settled`/`payment.failed`; transfer, audit
  và outbox ghi atomically. PROCESSING không phát event; replay/reconcile không phát event mới.
- Test PostgreSQL + RabbitMQ local với AuditService hiện có: user trong danh sách nhận một
  notification cho mỗi event, user ngoài danh sách nhận 0; cùng UUID được deduplicate sau restart.
  Chưa E2E với Execution deployment thật hoặc consumer Execution, không dùng ngân hàng thật.

## 2026-12-08 — Phase 2.15: Bank Integration

- Thêm API Finance Approver gửi, xem, xem lịch sử, retry và reconcile bank transfer của Order đã
  được S4 xác nhận. Chỉ gửi sau hành động POST rõ ràng; không đổi schema PaymentOrder cũ.
- Thêm durable bank-transfer-intents, một key/payload cố định theo Order, PostgreSQL unique index
  theo Order và key. BankClient POST không tự retry; sau timeout GET theo key rồi mới gửi lại nếu 404.
- Ghi audit và outbox `payment.settled`/`payment.failed` atomically khi terminal, không phát trùng.
  Đã kiểm với Bank Simulator local và HTTP stand-in; chưa tích hợp ngân hàng thật, chưa E2E với
  Execution deployment hoặc consumer event, không thay Decision/Execution/frontend.

## 2026-12-07 — Phase 2.14: Payment S4 Reservation Saga

- Pin evaluation từ Execution và GET đúng `/evaluations/{evaluationId}`; so khớp ID mốc/hợp đồng,
  decisionSha256, payableVnd, factsSha256. Chỉ RELEASE/PENALTY có thể tạo lệnh.
- Thêm Execution S4 adapter với JWT/khóa nội bộ theo route, timeout và schema kiểm chặt. Ghi
  reservation intent trước HTTP PUT; GET để hòa giải timeout và PUT lặp lại cùng ID/body khi cần.
- Order, audit và outbox ghi atomically. Transaction lỗi dẫn tới cancellation; confirmation lỗi
  giữ Order ở trạng thái chờ và thêm endpoint reconcile an toàn. Unique index giới hạn intent
  đang hiệu lực; chỉ lưu hash Idempotency-Key.
- Đã kiểm bằng HTTP stand-in cho Execution S4 và Decision. Chưa E2E với Execution deployment thật.
  Chưa tích hợp Bank Simulator, settled/failed, Decision engine hay frontend.

## 2026-12-04 — Phase 2.11: bank simulator và F2 preparation

- Thêm tiến trình bank simulator loopback với delay/failure/seed cấu hình qua environment, POST
  idempotent theo Idempotency-Key, status lookup sau timeout và metrics cục bộ.
- Thêm BankClient dùng ServiceClient sẵn có với timeout/retry/circuit breaker/bulkhead; chưa wire
  vào PaymentOrdersService. Thêm F2 harness cho slow, 30% failure, breaker, duplicate và bulkhead;
  xuất metrics JSON/Markdown.
- Test HTTP stand-in/local; không gọi service triển khai, không tạo PaymentOrder, reservation hoặc
  payment.settled; không triển khai S4/F2 E2E.

## 2026-12-04 — Phase 2.10: đọc Evaluation theo evaluationId

- DecisionReader dùng GET `/evaluations/{evaluationId}` khi có ID được caller cung cấp; xác nhận ID
  response và không fallback sang GET latest. Khi không có ID, hành vi GET latest giữ nguyên.
- Thêm HTTP stand-in tests cho exact-ID, 404/cross-organization 404, response mismatch, hash, tiền,
  HOLD/REJECT, timeout, 5xx, request ID/token và chỉ dùng GET.
- Chưa wire ID từ Execution vào readSnapshot/confirm; không mở S3/S4, không tạo Payment Order, không
  gọi POST upstream, không thay đổi schema hoặc quyền.

## 2026-12-03 — Phase 2.7.1: kiểm tra sequence Execution

- So sánh sequence của milestone detail với milestone cùng ID trong contract; sai khác trả 502
  `MILESTONE_SEQUENCE_MISMATCH` trước eligibility, Members và Decision. Sequence thiếu/sai kiểu
  tiếp tục bị từ chối là `UPSTREAM_ERROR`.
- Sửa comment ExecutionMembersReader cho đúng với việc reader đã nối vào read snapshot runtime.
- Thêm HTTP stand-in regression tests cho sequence khớp, lệch, thiếu, sai kiểu và ID import có `:`.
- Không thay đổi luồng ghi, S3/S4, Decision Engine hoặc dữ liệu demo.

- **fix(payment): refuse oversized amounts and unusable milestone ids** — số tiền từ nguồn không quá `MAX_CONTRACT_VND`, xét độ dài trước khi chuyển đổi; `milestoneId` không rỗng, không khoảng trắng đầu cuối, tối đa 2000 byte (bỏ giới hạn 60), không NUL hay surrogate lẻ (trước đây gây 500).
- **fix(payment): bind idempotency keys to the organization and validate members** — khoá `Idempotency-Key` gắn với tổ chức và người gọi; trả lại kết quả cũ chỉ khi còn đọc được lệnh (`404 RECORD_NOT_FOUND`); `members` từ nguồn phải là danh sách không rỗng, đúng kiểu `userId`, `side`, `duty` (`502 UPSTREAM_ERROR`).
- **feat(payment): VND payment orders and idempotency** — `POST /payment-orders` (chỉ nhận `milestoneId`, `Idempotency-Key`), `GET /payment-orders`, `GET /payment-orders/{id}`; tiền là chuỗi đồng; phạm vi bản ghi theo tổ chức bên mua; index duy nhất theo mốc; sự kiện `payment.order_created`. Nguồn mốc được chi (execution, decision) chưa nối: triển khai trả `503 UPSTREAM_UNAVAILABLE`.

## 2026-12-03 — Phase 2.4: tích hợp đọc Execution và Decision

- Thêm ExecutionReader dùng ServiceClient để đọc mốc, hợp đồng và eligibility; giữ canonical ID và kiểm buyer/snapshot.
- Thêm DecisionReader từ phần chuẩn bị đã review, kiểm kết quả đã lưu và bộ luật, đối chiếu plannedVnd với Execution.
- Nguồn mặc định đọc upstream thật nhưng luôn giữ chặn S4: eligibility false trả 409, đọc đủ vẫn 503; không ghi lệnh mới.
- Thêm test HTTP contract và test OrdersService/Repository, cập nhật OpenAPI, báo cáo TV5 và yêu cầu TV4.
- Không đổi engine, Execution, chassis, idempotency, index hoặc cờ frontend.

## 2026-12-03 — Phase 2.5: hoàn thiện kiểm chứng đọc

- Kiểm factsSha256 và tái tính decisionSha256 theo public contract; không chấm lại hoặc tự tính tiền.
- Bổ sung mã lỗi mismatch rõ ràng và đối chiếu hash/evaluation tham chiếu khi có; chưa có pin từ Execution.
- Cập nhật test stand-in, hash tham chiếu từ Decision main và báo cáo runtime thật riêng biệt.
- Không tạo lệnh, không POST payment-orders, không thay engine, quyền, demo, chassis hoặc frontend.

## 2026-12-03 — Phase 2.5.1: chuẩn bị reader Members độc lập

- Thêm ExecutionMembersReader GET-only, giữ nguyên duty/milestones null và kiểm contractId/sequence.
- Thêm phân loại assignment BUYER theo sequence; null scope là unknown, duty không cấp quyền.
- Execution main chưa có route/OpenAPI Members; reader chưa được wire vào runtime.
- Giữ nguyên authorization guard, PaymentOrder schema, Decision và S3/S4.

## 2026-12-03 — Phase 2.5.2: ghép Members vào read snapshot

- Thêm read snapshot composer ghép Members theo contractId với milestone, buyer organization và
  persisted Decision; giữ nguyên fields/scope, assignment chỉ là metadata phân công.
- Runtime confirm chưa gọi Members cho tới khi route có trên Execution main; xác nhận ghi vẫn 503.
  Không gọi POST /payment-orders hoặc reservation.
- TV4 route hiện chỉ có ở branch `feat/execution-members`; test dùng HTTP stand-in, chưa runtime E2E.

## 2026-12-03 — Phase 2.6: nối Members vào runtime read path

- ExecutionMembersReader được gọi trong ReadOnlyPayableMilestoneSource sau eligibility và trước
  Decision; giữ nguyên token/request ID, contractId, userId, side, duty và milestone sequences.
- Tích hợp assignment scope theo sequence: BUYER match, NOT_ASSIGNED hoặc SCOPE_UNKNOWN; duty không
  cấp quyền. Members upstream 403/404/timeout được kiểm qua HTTP stand-in.
- Execution main đã có route qua merge `448034d`; chưa xác minh runtime qua gateway. Read thành công
  vẫn fail-closed 503 vì S4/reservation/compensation/pinned evaluation chưa có.
- Không thay đổi order schema, idempotency, transaction, Decision Engine, quyền hoặc MILESTONE flag.
