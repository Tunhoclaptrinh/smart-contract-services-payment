# Service `payment`

Thẻ của service: AI và người đọc tệp này trước khi sửa mã. Chủ service cập nhật nó **trong cùng
commit** với mã theo luật ở mục 4 của `CLAUDE.md` (CI `pnpm check:docs` nhắc khi quên). Mẫu này nằm
trong khuôn; `scripts/new-service.sh` điền tên.

## Thông tin

| | |
| --- | --- |
| Chủ | TV5 (@youngtruong) |
| Cổng mặc định | 3007 (`bootstrapService({ port: 3007 })`; trong compose là 3000) |
| Database | `payment` (tài khoản `payment`, `infra/postgres-init.sql`), `PG_SCHEMA=payment` |
| Gọi qua gateway | `/api/v1/payment-orders`, `/api/v1/bank-callbacks` (`gateway/routes.json` của repo cha) |
| Thẻ nhiệm vụ | `docs/nhiem-vu/TV5.md` |

## Sơ đồ mã

Mỗi tệp trong `service/src` một dòng: làm gì. AI đọc bảng này thay vì mở từng tệp.

| Tệp | Làm gì |
| --- | --- |
| `main.ts` | Khởi động: `startPaymentService()` |
| `app.ts` | Module của service (controller, provider, guard) và `bootstrapService`; nhận nguồn mốc, BankClient/BankProvider, resolver người nhận, `BeneficiaryDirectory` và gắn `PaymentRecoveryWorker` |
| `storage.ts` | Index duy nhất cho Order, reservation đang hiệu lực và bank transfer theo order/key trong PostgreSQL; chỉ nhận `file` (dev, test) và `postgres` |
| `payment-orders/milestone-id.ts` | Quy tắc `milestoneId`: không rỗng, không khoảng trắng đầu cuối, tối đa 2000 byte, không NUL hay surrogate lẻ |
| `payment-orders/payment-order.ts` | Kiểu lệnh chi, trạng thái, `isPayableDecision` (BR-B10), phần lộ ra ngoài |
| `payment-orders/payable-milestone-source.ts` | Ghép Execution/Members/Decision thành snapshot; `prepare` yêu cầu evaluation pin, `verifyPinned` đọc lại đúng evaluation trước khi commit; giữ nguồn Unavailable để kiểm thử |
| `payment-orders/execution-reader.ts` | GET mốc, hợp đồng và eligibility qua ServiceClient; giữ evaluationId, decisionSha256, payableVnd từ Execution |
| `payment-orders/execution-members-reader.ts` | Reader GET Execution members; giữ nguyên duty/scope null, đối chiếu assignment theo sequence; gọi bằng token người dùng, không cấp quyền |
| `payment-orders/decision-reader.ts` | GET chính xác evaluation đã pin; kiểm ID, facts, tiền, bộ luật/hash; không fallback sang latest khi có ID |
| `payment-orders/execution-reservation-client.ts` | Adapter HTTP S4: JWT cho reserve, khóa nội bộ cho GET/confirm/cancel, timeout, strict response và không retry mù |
| `payment-orders/reservation-intent.ts` | Bản ghi durable của reservation, trạng thái saga, trường recovery và `recoverySystemActor` ít quyền nhất; chỉ lưu hash Idempotency-Key |
| `payment-orders/beneficiary-snapshot.ts` | Interface `BeneficiaryDirectory`, `UnavailableBeneficiaryDirectory` fail-closed, `buildBeneficiarySnapshot` bất biến và `maskAccountNumber` |
| `payment-orders/payment-recovery.worker.ts` | Worker đối soát tự động cho reservation/transfer chưa kết thúc: lease lock, phục hồi stale lock, exponential backoff, retry có giới hạn và leo thang thủ công |
| `bank-simulator/main.ts` | Entrypoint độc lập cho ngân hàng giả lập; chỉ bind loopback, mở `BankSimulatorRepository` (`memory` hoặc `postgres`), không thuộc Nest Payment hoặc gateway |
| `bank-simulator/bank-simulator-repository.ts` | Repository cho Bank Simulator: `PostgresBankSimulatorRepository` (schema riêng `bank_simulator`, unique constraint, không fallback memory) và `MemoryBankSimulatorRepository` cho unit test |
| `bank-simulator/bank-simulator.ts` | HTTP simulator, idempotency theo `requestHash`, delayed result, seeded outcome, phục hồi giao dịch `PROCESSING` qua repository và metrics cục bộ |
| `bank-simulator/bank-provider.ts` | Interface `BankProvider`, `SimulatorBankProvider`, cấu hình `BANK_PROVIDER`/`LIVE_PAYOUT_ENABLED` và factory chọn `SimulatorBankProvider` hoặc `PayOSBankProvider` |
| `bank-simulator/payos-signature.ts` | Thuật toán ký và xác thực HMAC-SHA256 cho payOS Payout API v1 (`deepSortObject`, `canonicalizePayOSData`, `signPayOSData`, `verifyPayOSSignature`) |
| `bank-simulator/payos-client.ts` | HTTP client cho payOS Payout API v1 (`https://api-merchant.payos.vn`), `redirect: "error"`, timeout, breaker và bulkhead |
| `bank-simulator/payos-provider.ts` | `PayOSBankProvider` và `mapPayOSPayoutToInternal` ánh xạ `approvalState` + `transactions[].state` sang trạng thái nội bộ |
| `bank-simulator/live-payout-guard.ts` | Kiểm tra an toàn live payout: `LIVE_PAYOUT_ENABLED`, credentials, chống demo/mock, hạn mức từng lệnh và hạn mức ngày atomic |
| `bank-simulator/bank-client.ts` | HTTP client cho simulator; POST không tự retry, GET tra cứu, timeout, breaker và bulkhead |
| `bank-simulator/transfer-intent.ts` | Collection và trạng thái riêng của ngân hàng: PENDING, PROCESSING, SETTLED, FAILED, `provider` cố định và trạng thái recovery |
| `bank-simulator/settlement-recipients.ts` | Chọn người nhận từ Finance Approver đã xác thực; kiểm metadata, không đọc danh sách từ caller hoặc toàn bộ members |
| `bank-simulator/bank-transfers.service.ts` | Gửi lệnh sau S4 CONFIRMED qua `BankProvider`, khóa provider trên intent, đối soát sau timeout, audit và outbox terminal |
| `bank-simulator/bank-transfers.controller.ts` | API gửi, xem, lịch sử, retry và reconcile cho Finance Approver bên mua |
| `payment-orders/payment-orders.service.ts` | Saga reservation → Order/audit/outbox atomic → confirmation; cancellation khi commit thất bại, reconcile khi kết quả HTTP chưa rõ |
| `payment-orders/payment-orders.controller.ts` | Route `/payment-orders` và `/{id}/reconcile`, quyền `payments:transfer`, idempotency theo tổ chức |
| `payment-orders/idempotency.ts` | `Idempotency-Key` trên `IdempotencyStore` của chassis: khoá gắn với (tổ chức, người gọi) từ token; chỉ trả lại khi người gọi còn đọc được lệnh |
| `payment-orders/dto.ts` | Đầu vào: chỉ `milestoneId`; lọc, phân trang |

## Sơ đồ luồng

Luồng chính của service (Mermaid). Sửa khi đổi luồng, thêm lời gọi sang service khác hoặc sự kiện.
Nguồn mặc định đã nối S4; preflight chỉ tạo Order khi có evaluation pin hợp lệ và reservation thành công.

```mermaid
sequenceDiagram
  participant P as Payment
  participant E as Execution
  participant D as Decision
  participant B as Bank Simulator
  participant A as Audit
  P->>E: GET /milestones/{id} (token, requestId)
  P->>E: GET /executions/{contractId}
  P->>E: GET /milestones/{id}/payment-eligibility
  alt eligible=false
    P-->>P: 409 MILESTONE_NOT_ELIGIBLE, không ghi lệnh
  else eligible=true
    P->>E: GET /executions/{contractId}/members
    P->>D: GET /evaluations/{evaluationId}
    alt HOLD/REJECT hoặc lỗi upstream
      D-->>P: lỗi 4xx hoặc 502/503/504
    else RELEASE/PENALTY hợp lệ
      P->>P: Lưu reservation intent RESERVING
      P->>E: PUT reservation (JWT + X-Payment-Key)
      P->>D: GET pinned evaluation lần nữa
      P->>P: Ghi Order + audit + outbox cùng transaction
      P->>E: PUT confirmation (X-Payment-Key)
      P->>P: Lưu CONFIRMED hoặc CONFIRMATION_PENDING
      opt Finance Approver chủ động gửi tiền sau CONFIRMED
        P->>P: Lưu bank transfer intent PENDING và key cố định
        P->>B: POST /transfers (Bank Simulator)
        P->>P: Cập nhật PROCESSING/SETTLED/FAILED + audit/outbox
        P-->>A: payment.settled/failed qua outbox + RabbitMQ nếu terminal
        P->>B: GET /transfers/by-idempotency-key/{key} khi cần đối soát
      end
    end
  end
```

## Dữ liệu sở hữu

Chỉ service này ghi các bảng (collection) dưới đây; service khác hỏi qua API hoặc sự kiện.

| Collection | Ý nghĩa | Khai báo trong `packages/contracts/resources.json`? |
| --- | --- | --- |
| payments | Lệnh chi: `organizationId` (bên mua), `createdBy`, `members`, `contractId`, `milestoneId`, `amountVnd` (chuỗi đồng), `decision {evaluationId, decision, decisionSha256}`, `status`, `idempotency.keySha256` | **không**, cố ý: khai báo sẽ mở CRUD chung (sửa, xoá) trên lệnh chi |
| idempotency-keys, outbox | Của chassis | không |
| payment-reservation-intents | Reservation ID, nguồn quyết định, hash khóa idempotency, trạng thái, Order ID và thời gian; PostgreSQL giữ duy nhất intent chưa CANCELLED trên mỗi mốc | không |
| bank-transfer-intents | Một bank instruction cho mỗi Order, key cố định, transferId, amountVnd, status, attempts, reference, error, lịch sử, lease gửi và recipientIds cố định lúc gửi; PostgreSQL unique theo Order và key | không, tránh mở CRUD chung |

Quyền theo bản ghi: `isRecordVisible("payments", "transfer", …)`, tức `payments:transfer` phạm vi
`org` theo `organizationId`. `members` được lưu nhưng chưa mở quyền đọc cho ai (chưa có quyền đọc
lệnh chi trong `permissions.json`).

## Endpoint

Chi tiết ở `service/openapi.yaml`. Mỗi endpoint có ít nhất một lỗi nghiệp vụ 4xx kèm mã.

| Phương thức, đường dẫn | Quyền | Lỗi nghiệp vụ | Trạng thái |
| --- | --- | --- | --- |
| `POST /payment-orders` (`Idempotency-Key`) | `payments:transfer`, bên mua | 409 `MILESTONE_NOT_ELIGIBLE`, `DECISION_NOT_PAYABLE`, `ORDER_EXISTS`, `RESERVATION_IN_PROGRESS`; 422 `IDEMPOTENCY_KEY_REUSED`; 403; 502/503/504 upstream | S4 saga; đã kiểm HTTP stand-in |
| `GET /payment-orders?status=&milestoneId=&page=&limit=`, `GET /payment-orders/{id}` | `payments:transfer`, bên mua | 404 `RECORD_NOT_FOUND`; 403 | làm |
| `POST /payment-orders/{id}/reconcile` | `payments:transfer`, bên mua | 404 `RECORD_NOT_FOUND`; 409 `RESERVATION_STATE_CONFLICT`; 502/503/504 upstream | Xác nhận lại reservation của Order đã commit; không tạo Order/event mới |
| `POST /payment-orders/{orderId}/bank-transfers` | Finance Approver bên mua, `payments:transfer` | 409 `ORDER_NOT_CONFIRMED`, `TRANSFER_EXISTS`, `NO_NOTIFICATION_RECIPIENTS`; 503 `RECIPIENT_METADATA_MISSING`; 403/404; 502/503/504 bank | Gửi rõ ràng đúng một intent |
| `GET /payment-orders/{orderId}/bank-transfers`, `GET .../history` | Finance Approver bên mua, `payments:transfer` | 404 `TRANSFER_NOT_FOUND`; 403 | Trạng thái lưu và lịch sử |
| `POST /payment-orders/{orderId}/bank-transfers/reconcile`, `POST .../retry` | Finance Approver bên mua, `payments:transfer` | 409 `TRANSFER_FINAL`, `TRANSFER_IN_PROGRESS`; 404; 502/503/504 bank | GET theo key trước khi gửi lại cùng key/body |
| `POST /payment-orders/{id}/approval` | phê duyệt tài chính | 409 `ALREADY_APPROVED`; 403 | chưa làm |
| `POST /payment-orders/{id}/retry` | phê duyệt tài chính | 409 `ALREADY_SETTLED` | chưa làm |
| `POST /bank-callbacks` | ngân hàng (chữ ký HMAC) | 401 | chưa làm |

## Bank Simulator local

Đây là tiến trình thử nghiệm riêng, không phải endpoint Payment và không có gateway route.
BankTransfersService gọi qua `BankProvider` (`SimulatorBankProvider`) sau hành động Finance Approver. Tiến trình chỉ bind `127.0.0.1`; hỗ trợ `MemoryBankSimulatorRepository` (unit test) và `PostgresBankSimulatorRepository` (schema riêng `bank_simulator`, unique constraint trên `idempotency_key` và `order_id`, không fallback memory khi PostgreSQL lỗi).

| Phương thức, đường dẫn của tiến trình simulator | Kết quả |
| --- | --- |
| `GET /health` | Health check |
| `POST /api/v1/transfers` + `Idempotency-Key` | Nhận `orderId`, `amountVnd`; `202`/`PENDING` khi xử lý, `200`/`SETTLED` hoặc `FAILED` khi xong; cùng key/payload replay, payload khác `409 IDEMPOTENCY_KEY_REUSED` |
| `GET /api/v1/transfers/by-idempotency-key/{key}` | Tra cứu `PROCESSING`, `SETTLED` hoặc `FAILED` |
| `GET /api/v1/__f2/metrics` | Bộ đếm cục bộ phục vụ harness; không được route qua Payment/gateway |

`BANK_SIMULATOR_PORT` mặc định 3999, `BANK_SIMULATOR_DELAY_MS` mặc định 5000,
`BANK_SIMULATOR_FAILURE_RATE` mặc định 0.30 và `BANK_SIMULATOR_SEED` mặc định cố định cho F2.
Khởi động riêng sau khi build bằng `node service/dist/bank-simulator/main.js`; chạy thí nghiệm bằng
`node service/integration/f2-harness.mjs`. Harness tạo các báo cáo `f2-results/metrics.json` và
`f2-results/metrics.md`.

BankClient dùng ServiceClient với timeout 3000 ms, breaker 5 lỗi/10 giây/mở 10 giây và bulkhead 5
request. GET tra cứu có retry theo cấu hình; POST đặt retries=0, do Payment điều phối sau GET.
Simulator hỗ trợ `BANK_SIMULATOR_STORAGE=postgres` (`BANK_SIMULATOR_PG_SCHEMA=bank_simulator`) để giữ trạng thái qua restart; mặc định `memory` cho unit test cục bộ.

## Sự kiện

| Phát | Nhận |
| --- | --- |
| `payment.order_created` `{ orderId, milestoneId, amountVnd }` (danh mục không yêu cầu `recipientIds`) | — |
| `payment.settled` `{ orderId, milestoneId, amountVnd, recipientIds }` | Execution, Audit (đã kiểm Audit consumer qua RabbitMQ local) |
| `payment.failed` `{ orderId, milestoneId, reason, recipientIds }` | Execution, Audit (đã kiểm Audit consumer qua RabbitMQ local) |

Terminal event chỉ phát một lần khi chuyển trạng thái trong cùng PostgreSQL transaction với transfer
record và audit. `recipientIds` lấy từ Finance Approver đã xác thực tại lúc gửi, được cố định trong
transfer intent; không đưa vào facts hoặc decision hash và không lấy toàn bộ members. Audit tạo
notification theo event UUID + user ID, consumer deduplicate theo event UUID. Danh mục `events.json`
không có sự kiện "duyệt lệnh chi".

## Nguồn CodeCash

Tệp trong `../codecash` chuyển vào service này (xem `docs/DOI_CHIEU_CODECASH.md`), và đã chuyển chưa.

| Tệp cũ | Sang | Trạng thái |
| --- | --- | --- |
| `apps/api/src/domain/actions/payments.ts` (`transferToAccounting`) | `payment-orders/` | một phần: chỉ quyết định trả tiền, đúng tổ chức bên mua, một lệnh mỗi mốc |
| `apps/api/src/payment-gateway.ts` | BankClient và simulator | đã chuyển nguyên tắc stable idempotency key; không lấy giả lập nhận ngay hoặc lãi chậm trả cũ |

## Rà soát nghiệp vụ

Chỗ mã cũ lệch, thiếu so với `../codecash/docs/NGHIEP_VU.md` và thiết kế mới, và đã xử lý thế nào.

| Điểm | Xử lý |
| --- | --- |
| Mã lỗi cũ `NOT_PAYABLE`, `ALREADY_TRANSFERRED`, `NOT_FINANCE_APPROVER` | Dùng mã của `PHAN_TICH_THIET_KE.md` §6 (`DECISION_NOT_PAYABLE`, `ORDER_EXISTS`, `PERMISSION_DENIED`); **chờ nhóm trưởng xác nhận** |
| Bản cũ cộng lãi chậm trả vào số chi | Chưa làm; số tiền lệnh đúng bằng số decision trả; **chờ quyết định** |
| `@Idempotent()` của chassis gắn khoá theo người dùng và route, trả lại không kiểm quyền bản ghi | Service dùng `IdempotencyStore.run()` với khoá gắn thêm tổ chức và kiểm lại quyền đọc khi trả lại; **đề nghị phần nền hỗ trợ**. Khoá lưu theo cách cũ không còn được trả lại (gửi lại nhận 409 `ORDER_EXISTS`), tự hết hạn sau 24 giờ |
| `members` của gói hợp đồng bắt buộc `side`, `duty`; execution hiện chỉ lưu `userId`, `side` | Payment bắt buộc `userId`, danh sách không rỗng; `side`, `duty` có thể vắng, có thì phải đúng kiểu; **chờ TV4 xác nhận** |
| `members` có cấp quyền đọc lệnh chi không: `PHAN_TICH_THIET_KE.md` §6 ghi "thành viên bên mua", execution và contract đòi người gọi nằm trong `members`, còn `payments:transfer` là phạm vi `org` | Giữ theo ma trận quyền: người phê duyệt tài chính của bên mua đọc được dù không nằm trong `members`; `GET` và trả lại idempotency dùng cùng một phép kiểm; **chờ nhóm trưởng, TV4 xác nhận** |
| Số tiền từ nguồn: chuỗi đồng chuẩn, không quá `MAX_CONTRACT_VND` của `money.ts` (xét độ dài trước khi chuyển đổi) | Vượt thì `502 UPSTREAM_ERROR`, không ghi gì. `"0"` vẫn như cũ (chờ quyết định) |
| `milestoneId`: contract giới hạn `contractId` 60 ký tự nhưng execution ghép `<contractId>:<sequence>` và không giới hạn | Bỏ giới hạn 60; dùng 2000 (mặc định trường chuỗi của phần nền), tính theo byte vì index duy nhất có giới hạn byte; **chờ TV4 xác nhận độ dài tối đa** |
| Pipe chung chuyển kiểu ngầm: `milestoneId` là số được nhận thành chuỗi | Hành vi của phần nền, chưa đổi |
| `TV5.md`: trùng khoá → 200 | Chassis `@Idempotent()` trả lại đúng status cũ (201); giữ theo chassis, **chờ xác nhận** |
| Khoá idempotency kẹt `IN_PROGRESS` 24 giờ nếu tiến trình sập giữa chừng | Giới hạn của chassis (có test); đọc kết quả bằng `?milestoneId=`, gửi khoá mới; **đề nghị sửa ở phần nền** |
| Quyết định trả tiền với số tiền `"0"` | Chưa có quy tắc nên chưa chặn; **chờ quyết định** |
| `milestoneId` được coi là duy nhất toàn hệ (request chỉ gửi `milestoneId`) | **Chờ TV4 xác nhận** |
| `PENALTY_CAP_EXCEEDS_LEGAL_LIMIT` | Phát sinh khi soạn hợp đồng (contract); payment không tự phát, mã của service khác đi qua nguyên vẹn |
| CodeCash cho gửi lại delivery FAILED | Simulator khóa kết quả theo cùng idempotency key; gửi lại một kết quả FAILED không tạo giao dịch mới. Phase 2.15 chỉ retry trạng thái chưa rõ (PENDING/PROCESSING), giữ key và body; FAILED là terminal. Không tự cấp key mới để né kết quả. |
| CodeCash có cổng giả lập xác nhận ngay khi thiếu URL | Payment chỉ gọi Bank Simulator local sau hành động của Finance Approver; không tự coi đã nhận hoặc đã chi nếu không gọi HTTP. |

## Cải tiến so với CodeCash

Những gì làm khác hoặc tốt hơn bản cũ, và vì sao (dùng cho báo cáo).

- Một mốc một lệnh được giữ ở database (index duy nhất), không chỉ ở mã ứng dụng.
- Tiền là chuỗi đồng nguyên, lưu đúng như decision trả, không đổi đơn vị, không làm tròn.
- Lệnh, nhật ký và sự kiện ghi trong cùng một giao dịch (outbox).
- `Idempotency-Key` cho yêu cầu tạo lệnh.
- Bank instruction giữ key và payload không đổi qua retry, tra cứu trước khi gửi lại sau timeout;
  trạng thái ngân hàng tách khỏi reservation S4 và PaymentOrder để giữ tương thích API.

## Phase 2.4 — Hợp đồng TV4 xác nhận ngày 03/12/2026

- Giữ nguyên ID từ Execution: demo MS0415, import APP-HTTP-1:1, Data Pack MS0020. Chỉ URL-encode
  trong path. Không tự ghép ID hay suy ra members từ pending.subject.
- EXECUTION_URL và DECISION_URL là URL gốc không gồm /api/v1. ServiceClient chuyển tiếp Bearer token
  và x-request-id từ audit context; timeout mỗi GET 3000 ms, retries=0. Không POST upstream.
- ExecutionReader kiểm đầy đủ hình dạng mốc/pending; contract.id và buyer.id; mốc có đúng một lần
  trong contract.milestones và contractId khớp; eligibility có ID, status, boolean hợp lệ.
  Khi eligible=true, trạng thái/tiền giữa các snapshot phải khớp. Đây chỉ là kiểm tra đọc, không khóa.
- buyer.id phải khớp organizationId trong actor đã xác thực. Execution kiểm contracts:read,
  membership/phạm vi, payments:transfer và BUYER. Decision kiểm engine:read và tổ chức trong token.
  Payment không giả lập members và không tự cấp quyền. FINANCE_APPROVER BUYER có tên trong hợp đồng
  là actor tham chiếu theo TV4; test stand-in kiểm chuyển tiếp lỗi, không chứng minh quyền trên deployment.
- DecisionReader kiểm persisted=true, dryRun=false, UUID evaluationId, ID mốc/hợp đồng và plannedVnd
  khớp Execution; số tiền nguyên đồng trong MAX_CONTRACT_VND; ruleSet.id/version/sha256 và
  reproducibility.decisionSha256. Hash mới kiểm định dạng, không tái tính. Không dùng rawPenaltyVnd.
  Chỉ dùng BigInt kiểm bất biến, không tính/làm tròn số chi. Số lớn hơn Number.MAX_SAFE_INTEGER cũng
  vượt trần 10^12 hiện tại nên bị từ chối 502; không đổi thành Number rồi làm mất chính xác.
- Khi caller cung cấp evaluationId, DecisionReader đọc đúng GET /evaluations/{evaluationId}, xác
  nhận ID trong response và không fallback sang kết quả mới nhất. Không có ID thì read-only
  preflight giữ GET /decisions/{milestoneId}. Read snapshot hiện chưa nhận ID từ Execution, chưa
  dùng nhánh exact-by-ID trong confirm/tạo lệnh; kết quả đọc đầy đủ vẫn luôn bị chặn với 503.
- 409 MILESTONE_NOT_ELIGIBLE khi eligible=false; HOLD/REJECT trả DECISION_NOT_PAYABLE; lỗi upstream
  4xx giữ status/code; dữ liệu sai 502, mất kết nối 503, timeout 504. Không ghi order/audit/outbox tạo
  lệnh khi lỗi hoặc chưa có S4. IdempotencyStore có thể ghi/nhả dấu yêu cầu theo cơ chế sẵn có.
- Không thêm endpoint, không gọi POST /evaluations hoặc /payment-orders trên deployment; không sửa
  trạng thái mốc, không phát sự kiện giả. Frontend MILESTONE_ID_VERIFIED vẫn false và không sửa.
- Còn thiếu: Execution gửi facts/nhận decision.made, evaluationId được ghim, API reservation + tra cứu
  trạng thái + bù trừ. Members đã được nối vào runtime read path; chưa xác minh liên service qua gateway.

Chi tiết kiểm thử và yêu cầu tiếp theo: docs/bao-cao/TV5.md và service/integration/TV4_FOLLOWUP.md.

## Phase 2.5 — xác minh read integration

Phase 2.4 đã merge qua PR #7 tại commit ab61218 (head 311f893). PR #8 đang mở trên nhánh
feat/tv5-payment-phase24 (remote head e8f5dd4). Phase 2.5.1 tiếp tục từ local merge-base
f82002e đã đồng bộ Payment main ab61218; không merge PR.

- DecisionReader bổ sung kiểm factsSha256 bắt buộc và các trường dùng trong digest. Đối chiếu
  decisionSha256 ở reproducibility với SHA-256 canonical của đúng tập trường được OpenAPI và
  Decision persistence.py công bố, gồm evaluationId, quyết định, số chi/phạt và evidence.
  Đây là kiểm toàn vẹn response, không tính tiền phạt, không chạy engine hoặc xác nhận reservation.
- factsSha256 chỉ kiểm định dạng hoặc đối chiếu tham chiếu đáng tin cậy nếu có; không tái tính từ
  facts trong response vì đó không phải nguyên gói SCW_MILESTONE_FACTS_V1 đầu vào.
- Khi có evaluationId kỳ vọng, GET latest phải trả đúng ID đó. Tham chiếu decision/facts hash
  khác trả 409 DECISION_CHANGED. Preflight hiện chưa có evaluationId do Execution ghim, không
  tuyên bố đã xác minh current evaluation xuyên service hoặc atomic snapshot.
- Sai ID mốc/hợp đồng/plannedVnd trả 502 với mã DECISION_MILESTONE_MISMATCH,
  DECISION_CONTRACT_MISMATCH, DECISION_PLANNED_AMOUNT_MISMATCH. Digest sai trả 502
  DECISION_HASH_MISMATCH. Thiếu trường bắt buộc không tự điền, vẫn 502 UPSTREAM_ERROR.
- Không giả định hash nằm trong event decision.made; không sửa consumer hoặc adapter facts.
- Main Execution chưa có route members hoặc summary. Không dùng API dự kiến, không suy thành
  viên từ pending.subject. Phase 2.5.1 có adapter GET độc lập nhưng chưa wire vào runtime.
- Giữ MILESTONE_ID_VERIFIED=false. Không gọi POST /payment-orders trong Phase 2.5. Không chạy
  pnpm test toàn bộ vì suite cũ có POST tạo lệnh với FakeSource; chỉ chạy các suite đọc an toàn.

Kết quả runtime và các giới hạn stack local nằm ở docs/bao-cao/TV5.md. Nội dung hash chỉ được kiểm
định dạng ở Phase 2.4 (mục trên); Phase 2.5 bổ sung tái tính decisionSha256 như mô tả tại đây.

## Phase 2.5.1 — Execution members reader

- `ExecutionMembersReader` gọi duy nhất GET `/executions/{contractId}/members`, URL-encode ID,
  chuyển tiếp Bearer token/request ID, timeout 3000 ms và không retry. Reader kiểm contractId,
  members và trường bắt buộc; giữ nguyên thứ tự, userId, side, duty (kể cả null/giá trị mới) và
  milestones là sequence số nguyên dương hoặc null. Danh sách rỗng hợp lệ.
- `buyerAssignment` chỉ báo ASSIGNED khi có thành viên BUYER với sequence khớp; SUPPLIER hoặc
  sequence khác là NOT_ASSIGNED; `milestones: null` là SCOPE_UNKNOWN. duty không tham gia quyết
  định. Đây là phân loại dữ liệu, chưa phải cấp quyền hoặc policy của endpoint.
- Tại thời điểm Phase 2.5.1, Execution `origin/main` ở `afe30013` chưa khai báo route members;
  reader khi đó chưa được gọi bởi nguồn đọc.
- Không đổi guard `payments:transfer`, policy thành viên, schema PaymentOrder, Decision, dữ liệu
  demo hoặc S3/S4. Muốn wire cần TV4 merge route/OpenAPI, xác nhận ý nghĩa null scope và chốt
  liệu Finance Approver phải là thành viên BUYER hay chỉ cần quyền/org hiện hành.

## Phase 2.5.2 — ghép Members vào read snapshot

- `ReadOnlyPayableMilestoneSource.readSnapshot` ghép milestone/contract/eligibility, Members theo
  contractId và Decision theo milestoneId, chuyển cùng Bearer token. Members contractId phải khớp
  contract của milestone; DecisionReader tiếp tục kiểm milestoneId, contractId và plannedVnd.
- Snapshot giữ nguyên toàn bộ `userId`, `side`, `duty`, `milestones` và thứ tự các dòng. Phân loại
  assignment chỉ dùng BUYER + sequence canonical; `milestones: null` là `SCOPE_UNKNOWN`. Duty không
  cấp quyền; kiểm tra `payments:transfer` và buyer organization vẫn theo guard/Execution hiện có.
- `readSnapshot` là adapter nội bộ/read-only, hiện chỉ được gọi trực tiếp trong HTTP stand-in test.
  Runtime `confirm` chưa gọi Members vì route chưa có trên Execution main; sau khi đọc hiện tại
  vẫn trả 503 `UPSTREAM_UNAVAILABLE`. Không reservation, không tạo Order, không gọi endpoint ghi.
- TV4 API hiện nằm ở `feat/execution-members` commit `3527e27`; Execution `origin/main` vẫn
  `afe30013` và chưa có route trong OpenAPI. Tests dùng HTTP stand-in; chưa xác minh runtime thật.

## Phase 2.6 — Members runtime read integration

- Đã fetch xác nhận Execution `origin/main` chứa merge `448034d23540d256e508ba23dddc0b169990e469`
  (main hiện tại `7141aee1ce9588398396793b422f99fbdb1c3c0b`). Payment main được đồng bộ tới
  `e65c287e199817022bceff3a82dae84d2d753bc9` trước triển khai.
- `ReadOnlyPayableMilestoneSource.confirm` nay gọi `readSnapshot`: Execution milestone/contract/
  eligibility, GET Members bằng `ExecutionMembersReader`, rồi Decision. Members được ghép theo
  contractId đã kiểm và sequence gốc của milestone; Authorization Bearer và request ID được
  ServiceClient chuyển tiếp. Response sai contractId/schema bị từ chối.
- Giữ nguyên `userId`, side, duty, milestones và thứ tự; nhiều duty là các dòng riêng. Chỉ BUYER
  có sequence tương ứng được phân loại `ASSIGNED`; SUPPLIER/sequence không khớp/user vắng là
  `NOT_ASSIGNED`; milestones null là `SCOPE_UNKNOWN`. Duty không thay `payments:transfer`.
- Sau khi tất cả lượt đọc hợp lệ, confirm vẫn trả 503 `UPSTREAM_UNAVAILABLE`: chưa có reservation,
  compensation/cancellation hoặc evaluation pin. 403/404/timeout/unavailability của Members được
  giữ theo mapping ServiceClient. MILESTONE_ID_VERIFIED vẫn false; không thay đổi schema order,
  idempotency, unique index, transaction, Decision hoặc Execution.
- Test stand-in chứng minh HTTP contract và runtime source call sequence; chưa có kiểm thử qua
  gateway/deployed Execution runtime trong môi trường này.

## Phase 2.7.1 — nhất quán sequence từ Execution

- ExecutionReader yêu cầu sequence là số nguyên an toàn dương ở cả API chi tiết mốc và contract.
  Nếu hai giá trị hợp lệ nhưng khác nhau, trả 502 `MILESTONE_SEQUENCE_MISMATCH` trước khi gọi
  eligibility, Members hoặc Decision. Thiếu trường hoặc sai kiểu trả 502 `UPSTREAM_ERROR`; không
  ép kiểu hay suy đoán sequence.
- ExecutionMembersReader được gọi trong read snapshot runtime; assignment vẫn chỉ là metadata,
  không cấp quyền. Regression tests dùng HTTP stand-in, gồm ID import `APP-HTTP-1:1` và các ca
  mismatch/malformed sequence; không phải kiểm thử E2E với Execution triển khai thật.

## Phase 2.10 — đọc Evaluation chính xác theo ID

- DecisionReader chọn GET `/evaluations/{evaluationId}` khi caller cung cấp UUID. API này được
  mô tả trong Decision PR #11; không dùng GET latest làm phương án dự phòng nếu API trả 404 hoặc
  lỗi. Response phải cùng evaluationId, milestoneId và contractId đã yêu cầu; `persisted=true`,
  `dryRun=false`, hash hợp lệ và tiền là chuỗi đồng nguyên theo quy tắc hiện có.
- Không có evaluationId thì giữ nguyên GET `/decisions/{milestoneId}` cho read-only preflight.
  ServiceClient tiếp tục chuyển tiếp Bearer token và request ID; quyền/phạm vi tổ chức được Decision
  kiểm tra từ token. Reader trace chưa được thêm vì không cần để đọc Evaluation này.
- Tại Phase 2.10, `readSnapshot` chưa được wire với evaluationId từ Execution; chưa mở tạo lệnh
  hoặc S4. Test dùng HTTP stand-in, không phải runtime E2E.

## Phase 2.14 — Payment S4 Reservation Saga

- Payment lấy buyer, số tiền và decision từ Execution/Decision; request body chỉ chứa
  `milestoneId`. Chỉ RELEASE/PENALTY tạo Order. Evaluation ID, decisionSha256, payableVnd và
  factsSha256 được đối chiếu trước reservation và đọc lại đúng ID sau reservation.
- `EXECUTION_URL` phải là origin HTTP(S) hợp lệ; `EXECUTION_PAYMENT_KEY` dài tối thiểu 32 byte;
  `EXECUTION_RESERVATION_TIMEOUT_MS` mặc định 3000 ms. Reserve gửi token người dùng cùng
  `X-Payment-Key`; GET/confirmation/cancellation dùng khóa nội bộ. ServiceClient chuyển tiếp
  `x-request-id`. Không retry PUT tự động.
- Ghi intent `RESERVING` trước PUT. Sau reserve là `RESERVED`; ghi Order, audit và outbox trong
  một transaction rồi chuyển `ORDER_COMMITTED`, `CONFIRMATION_PENDING`, `CONFIRMED`.
  Lỗi transaction dẫn tới cancellation `PAYMENT_ORDER_CREATE_FAILED`; nếu cancellation lỗi,
  intent ở `CANCELLATION_PENDING`. Confirmation lỗi sau commit giữ Order và
  `CONFIRMATION_PENDING`; endpoint reconcile GET reservation rồi xác nhận lại cùng Order ID.
- PostgreSQL có unique index một intent chưa CANCELLED trên mỗi milestone, cộng với unique index
  Order cũ. Replay key lưu hash SHA-256; không lưu raw key. Trước khi retry reservation có kết quả
  chưa rõ, Payment GET cùng reservation ID; nếu 404 mới PUT lại cùng ID và body.
- Đã kiểm bằng HTTP stand-in cho Execution S4 và Decision. Chưa E2E với Execution deployment thật,
  chưa tích hợp Bank Simulator hoặc `payment.settled`/`payment.failed`; frontend và
  `MILESTONE_ID_VERIFIED` giữ nguyên.

## Phase 2.15 — Bank Integration

- Finance Approver bên mua phải gọi `POST /payment-orders/{orderId}/bank-transfers` rõ ràng.
  Payment đòi reservation S4 của Order đã `CONFIRMED`; không tự gửi ngay khi tạo Order.
- Transfer intent được lưu trước HTTP POST với key `payment:<orderId>` và amountVnd lấy từ Order.
  Một Order chỉ có một intent. `PENDING` là chưa biết kết quả, `PROCESSING` là ngân hàng đã nhận,
  `SETTLED`/`FAILED` là kết quả cuối. PaymentOrder schema/status và S4 reservation không đổi.
- Timeout, ngắt kết nối hay restart Payment không chứng minh ngân hàng chưa nhận. Reconcile GET
  `/transfers/by-idempotency-key/{key}`; chỉ khi 404 mới POST lại đúng key/body. Lượt gửi đang chạy
  có lease 10 giây để tránh concurrent POST; terminal state không retry. Simulator là tiến trình
  thử nghiệm local, state mất nếu chính simulator restart.
- Audit ghi người gửi, Order, số tiền, trạng thái và số lần thử qua bản ghi transfer cùng hash chain.
  Outbox `payment.settled`/`payment.failed` theo danh mục sự kiện, ghi atomically khi chuyển terminal,
  không phát lại cho replay. Đã kiểm API Payment với simulator thật và stand-in cho timeout chưa nhận;
  chưa E2E với Execution deployment hoặc consumer event, không dùng ngân hàng thật.

## Phase 2.16 — Settlement Events & Notification

- Envelope v1 và payload giữ nguyên `packages/contracts/events.json`: settled gồm
  `{orderId,milestoneId,amountVnd,recipientIds}`; failed gồm
  `{orderId,milestoneId,reason,recipientIds}`. PROCESSING không phát terminal event.
- `AuthenticatedApproverRecipients` lấy `actor.id` từ JWT đã xác thực sau khi kiểm role
  `FINANCE_APPROVER`, quyền `payments:transfer` và buyer organization. Danh sách cố định trong
  transfer intent trước HTTP POST ngân hàng. Source interface cho phép test adapter xác định;
  adapter test không phải nguồn production. Không nhận recipientIds từ body và không suy ID từ org.
- Intent cũ Phase 2.15 chưa có recipientIds được backfill từ actorId của lần dispatch đã lưu trong
  lịch sử (actor này đã qua guard). Nếu không có actorId, không chuyển terminal hoặc phát event;
  trả `RECIPIENT_METADATA_MISSING` để sửa metadata. Danh sách rỗng bị từ chối trước khi gửi ngân hàng.
- Cập nhật transfer, audit metadata và enqueue event trong cùng PostgreSQL transaction. Relay dùng
  UUID đã lưu trong outbox; restart/replay không sinh event mới. Đã kiểm bằng PostgreSQL và RabbitMQ
  local với chính AuditService đọc từ checkout sibling: A có trong recipientIds nhận mỗi loại đúng
  một notification, B ngoài danh sách nhận 0; gửi lại cùng UUID không tạo bản thứ hai.
- Chưa E2E với Execution deployment thật hoặc consumer Execution; chưa production-ready.

## Phase 2.17 — Payment Recovery & Durability

- **Durable Bank Simulator**: `PostgresBankSimulatorRepository` lưu `transfer_id`, `idempotency_key`,
  `request_hash`, `order_id`, `amount_vnd`, `status`, `final_status`, `bank_reference`,
  `scheduled_complete_at`, `completed_at`, `finalization_count` trong schema riêng `bank_simulator`
  với unique constraint trên `idempotency_key` và `order_id`. Giữ `MemoryBankSimulatorRepository` cho
  unit test; không tự động fallback sang memory khi PostgreSQL lỗi.
- **BankProvider abstraction**: Tách `BankProvider` khỏi `BankClient`. Phase 2.17 triển khai
  `SimulatorBankProvider` (`BANK_PROVIDER=SIMULATOR`, `LIVE_PAYOUT_ENABLED=false`) và lưu `provider`
  cố định cùng `TransferIntent`; không cho phép đổi provider của giao dịch đang xử lý hay fallback
  giữa các provider khi kết quả chưa xác định. Chừa điểm mở rộng cho `PayOSBankProvider` ở Phase
  2.18; không viết adapter payOS hoặc kích hoạt live payout trong phase này.
- **Automatic reconciliation (`PaymentRecoveryWorker`)**: Chạy nền và hỗ trợ `reconcileOnce()` cho
  `RESERVING`, `ORDER_COMMITTED`, `CONFIRMATION_PENDING`, `CANCELLATION_PENDING` (dùng
  `X-Payment-Key`, không lưu JWT người dùng hết hạn, không tự cấp quyền) và `TransferIntent`
  `PENDING`/`PROCESSING` (tra cứu `byIdempotencyKey` trước khi gửi lại cùng key/body). Lưu trạng
  thái recovery bền vững, áp dụng lease lock chống trùng worker, phục hồi stale lock sau restart,
  exponential backoff và giới hạn số lần thử; hết giới hạn chuyển sang
  `MANUAL_RECONCILIATION_REQUIRED` (`manualReconciliationRequired=true`), không tự đánh dấu `FAILED`.

## Phase 2.18 — Real Bank Provider Integration (payOS Payout API v1)

- **Cấu hình mặc định an toàn**: `BANK_PROVIDER=SIMULATOR`, `LIVE_PAYOUT_ENABLED=false` (placeholder trong `service/.env.example`, không lưu secret trong Git). Khi bật `BANK_PROVIDER=PAYOS` + `LIVE_PAYOUT_ENABLED=true`, bắt buộc đủ `PAYOS_CLIENT_ID`, `PAYOS_API_KEY`, `PAYOS_CHECKSUM_KEY`, `LIVE_PAYOUT_MAX_AMOUNT_VND`, `LIVE_PAYOUT_DAILY_LIMIT_VND`.
- **payOS Payout API v1 (`payos-signature.ts`, `payos-client.ts`, `payos-provider.ts`)**:
  - Base URL production cố định `https://api-merchant.payos.vn` (`redirect: "error"`); URL mock chỉ cho phép khi `NODE_ENV !== "production"` và `PAYOS_ALLOW_MOCK_URL=true`.
  - Ký request (`x-signature`) bằng HMAC-SHA256 canonical query string (deep sort alphabet, array giữ thứ tự, `null`/`undefined` -> `""`, `encodeURIComponent`), kèm `x-client-id`, `x-api-key`, `x-idempotency-key`; xác minh response header `x-signature` trên `data` theo chuẩn `@payos/node` (bắt buộc cho payout và balance).
  - Hỗ trợ tạo lệnh chi (`POST /v1/payouts`), tra cứu theo payout ID (`GET /v1/payouts/{id}`), tìm theo `referenceId` (`GET /v1/payouts?referenceId=...`), số dư (`GET /v1/payouts-account/balance`) và ước tính chi phí (`POST /v1/payouts/estimate-credit`).
  - Phân tách HTTP 200 `code: "607"` / `403` / Cloudflare non-JSON / timeout; kiểm chứng read-only qua `node service/scripts/verify-payos-readonly.mjs` (`LIVE_PAYOUT_ENABLED=false`, đã PASS với payOS production: balance `18000 VND`, lookup ID/reference, `x-signature` header, `SUCCEEDED` -> `SETTLED`, `2000 VND`).
  - Full Payment Service live payout E2E: **NOT RUN** (còn thiếu `BeneficiaryDirectory` thật, ràng buộc sở hữu kênh chi theo tổ chức, Gateway E2E và phân quyền chi thật đã xác thực).
- **Ánh xạ trạng thái & an toàn**:
  - Chỉ `SETTLED` khi giao dịch thực tế trong `transactions[]` khớp `referenceId`, `amount`, `toBin`, `toAccountNumber` và có `state === "SUCCEEDED"`. `approvalState` hoàn tất nhưng `transactions[]` rỗng/đang xử lý vẫn giữ `PROCESSING`. Trạng thái lạ/mơ hồ giữ non-terminal.
  - Timeout, 429, 5xx hoặc lookup 404 sau khi đã gửi (`attempts > 0`) không tự tạo lệnh thay thế; worker tra cứu theo `providerPayoutId` rồi `referenceId` và leo thang `MANUAL_RECONCILIATION_REQUIRED` nếu hết retry.
  - `BeneficiaryDirectory` fail-closed (`UnavailableBeneficiaryDirectory`) khi chưa có nguồn xác thực tài khoản thụ hưởng; chặn `DEMO_LOGIN=true` và dữ liệu demo/mock; ẩn số tài khoản trong API view, audit và RabbitMQ event.

## Phase 2.26 — payOS QR (thu tiền), thay payOS Payout

Chế độ `BANK_PROVIDER=PAYOS_QR`. **Đây là thu tiền, không phải chi cho nhà cung cấp.**

| Điểm | Hành vi |
|---|---|
| Tạo QR | `POST /payment-orders/{id}/qr-collection` (Finance Approver, order đã `CONFIRMED` S4). Một intent mỗi order; phát lại trả cùng QR. |
| Trạng thái | `PENDING` → `PROCESSING` (đang chờ trả) → `COLLECTED` (đủ tiền) hoặc `FAILED` (`CANCELLED`/`EXPIRED`). |
| Sự kiện | `payment.collected` / `payment.collection_failed` (chỉ audit). **Không** phát `payment.settled`; Execution không đổi mốc. |
| Webhook | `POST /api/v1/payos/webhook` (public ở gateway); sai chữ ký → 401; trùng → 200 `DUPLICATE_IGNORED`; lệch số tiền → cờ đối soát thủ công. |
| Đối soát | Người dùng, RecoveryWorker và webhook đều áp cùng một hàm; không bao giờ lùi trạng thái cuối; trả tiền sau khi đã đóng → cờ thủ công. |
| An toàn | `LIVE_PAYOUT_ENABLED` phải `false`; payout `PAYOS` không khởi động; bản ghi payout cũ chỉ đọc. |
| Cấu hình | `PAYOS_QR_CLIENT_ID/API_KEY/CHECKSUM_KEY` (hoặc `PAYOS_*`), `PAYOS_RETURN_BASE_URL`, `PAYOS_QR_TTL_SECONDS`. |
| Cờ bật | `PAYOS_QR_ENABLED=true` → QR thật thay simulator (như `BANK_PROVIDER=PAYOS_QR`); `false`/không đặt → simulator. Hai cách đặt phải khớp. `PAYOS_QR_ENABLED=choice` → cả hai kênh cùng khả dụng, người dùng chọn QR thật hoặc simulator trên giao diện cho từng lần thanh toán (mặc định simulator); kênh dùng trước khóa đơn đó. |
