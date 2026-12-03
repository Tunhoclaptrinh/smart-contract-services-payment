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
| `app.ts` | Module của service (controller, provider, guard) và `bootstrapService`; nhận nguồn mốc được chi để test thay |
| `storage.ts` | Index duy nhất "một mốc một lệnh" trên PostgreSQL; chỉ nhận `file` (dev, test) và `postgres` |
| `payment-orders/decision-reader.ts` | Adapter GET Decision qua ServiceClient: kiểm persisted, ID, tiền và hash; chưa nối nguồn tạo lệnh vì thiếu hợp đồng khóa mốc của Execution |
| `payment-orders/milestone-id.ts` | Quy tắc `milestoneId`: không rỗng, không khoảng trắng đầu cuối, tối đa 2000 byte, không NUL hay surrogate lẻ |
| `payment-orders/payment-order.ts` | Kiểu lệnh chi, trạng thái, `isPayableDecision` (BR-B10), phần lộ ra ngoài |
| `payment-orders/payable-milestone-source.ts` | Cổng lấy mốc được chi (execution, decision); bản mặc định từ chối 503 vì hợp đồng chưa chốt |
| `payment-orders/payment-orders.service.ts` | Tạo (kiểm tổ chức, quyết định, tiền; ghi lệnh, nhật ký, sự kiện cùng giao dịch), liệt kê, xem theo phạm vi bản ghi |
| `payment-orders/payment-orders.controller.ts` | Route `/payment-orders`, quyền `payments:transfer`, idempotency theo tổ chức |
| `payment-orders/idempotency.ts` | `Idempotency-Key` trên `IdempotencyStore` của chassis: khoá gắn với (tổ chức, người gọi) từ token; chỉ trả lại khi người gọi còn đọc được lệnh |
| `payment-orders/dto.ts` | Đầu vào: chỉ `milestoneId`; lọc, phân trang |

## Sơ đồ luồng

Luồng chính của service (Mermaid). Sửa khi đổi luồng, thêm lời gọi sang service khác hoặc sự kiện.
Phần đã làm: tạo lệnh. Bước khoá mốc và xác nhận quyết định nằm sau cổng `PayableMilestoneSource`,
**chưa nối** execution, decision.

```mermaid
sequenceDiagram
  participant W as Web (qua gateway)
  participant P as payment
  participant S as PayableMilestoneSource (chưa nối)
  participant DB as database + outbox
  W->>P: POST /payment-orders { milestoneId } + Idempotency-Key
  P->>P: quyền payments:transfer, khoá idempotency theo (tổ chức, người gọi)
  opt khoá đã có câu trả lời
    P-->>W: trả lại nếu còn đọc được lệnh, không thì 404
  end
  P->>P: đã có lệnh? (409 ORDER_EXISTS)
  P->>S: confirm(milestoneId, người gọi)
  alt chưa nối hoặc không tới được
    P-->>W: 503, không ghi gì, nhả khoá
  else quyết định không trả tiền
    P-->>W: 409 DECISION_NOT_PAYABLE
  else được chi
    P->>DB: lệnh APPROVED + nhật ký + payment.order_created (một giao dịch, index duy nhất theo mốc)
    P-->>W: 201 lệnh chi
  end
```

## Dữ liệu sở hữu

Chỉ service này ghi các bảng (collection) dưới đây; service khác hỏi qua API hoặc sự kiện.

| Collection | Ý nghĩa | Khai báo trong `packages/contracts/resources.json`? |
| --- | --- | --- |
| payments | Lệnh chi: `organizationId` (bên mua), `createdBy`, `members`, `contractId`, `milestoneId`, `amountVnd` (chuỗi đồng), `decision {evaluationId, decision, decisionSha256}`, `status`, `idempotency.keySha256` | **không**, cố ý: khai báo sẽ mở CRUD chung (sửa, xoá) trên lệnh chi |
| idempotency-keys, outbox | Của chassis | không |
| saga-log | Bước và bù trừ của S4 | chưa làm |

Quyền theo bản ghi: `isRecordVisible("payments", "transfer", …)`, tức `payments:transfer` phạm vi
`org` theo `organizationId`. `members` được lưu nhưng chưa mở quyền đọc cho ai (chưa có quyền đọc
lệnh chi trong `permissions.json`).

## Endpoint

Chi tiết ở `service/openapi.yaml`. Mỗi endpoint có ít nhất một lỗi nghiệp vụ 4xx kèm mã.

| Phương thức, đường dẫn | Quyền | Lỗi nghiệp vụ | Trạng thái |
| --- | --- | --- | --- |
| `POST /payment-orders` (`Idempotency-Key`) | `payments:transfer`, bên mua | 409 `DECISION_NOT_PAYABLE`, `ORDER_EXISTS`, `IDEMPOTENCY_IN_PROGRESS`; 422 `IDEMPOTENCY_KEY_REUSED`; 403; 404 `RECORD_NOT_FOUND` (gửi lại khoá của lệnh không còn được đọc); 502 `UPSTREAM_ERROR`; 503 `UPSTREAM_UNAVAILABLE` | làm; triển khai trả 503 tới khi nối nguồn |
| `GET /payment-orders?status=&milestoneId=&page=&limit=`, `GET /payment-orders/{id}` | `payments:transfer`, bên mua | 404 `RECORD_NOT_FOUND`; 403 | làm |
| `POST /payment-orders/{id}/approval` | phê duyệt tài chính | 409 `ALREADY_APPROVED`; 403 | chưa làm |
| `POST /payment-orders/{id}/retry` | phê duyệt tài chính | 409 `ALREADY_SETTLED` | chưa làm |
| `POST /bank-callbacks` | ngân hàng (chữ ký HMAC) | 401 | chưa làm |

## Sự kiện

| Phát | Nhận |
| --- | --- |
| `payment.order_created` `{ orderId, milestoneId, amountVnd }` (danh mục không yêu cầu `recipientIds`) | — |

Chưa phát: `payment.settled`, `payment.failed` (cần `recipientIds`; chờ ngân hàng và đối soát).
Danh mục `events.json` không có sự kiện "duyệt lệnh chi".

## Nguồn CodeCash

Tệp trong `../codecash` chuyển vào service này (xem `docs/DOI_CHIEU_CODECASH.md`), và đã chuyển chưa.

| Tệp cũ | Sang | Trạng thái |
| --- | --- | --- |
| `apps/api/src/domain/actions/payments.ts` (`transferToAccounting`) | `payment-orders/` | một phần: chỉ quyết định trả tiền, đúng tổ chức bên mua, một lệnh mỗi mốc |
| `apps/api/src/payment-gateway.ts` | ngân hàng mô phỏng | chưa |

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

## Cải tiến so với CodeCash

Những gì làm khác hoặc tốt hơn bản cũ, và vì sao (dùng cho báo cáo).

- Một mốc một lệnh được giữ ở database (index duy nhất), không chỉ ở mã ứng dụng.
- Tiền là chuỗi đồng nguyên, lưu đúng như decision trả, không đổi đơn vị, không làm tròn.
- Lệnh, nhật ký và sự kiện ghi trong cùng một giao dịch (outbox).
- `Idempotency-Key` cho yêu cầu tạo lệnh.

## Tích hợp TV5 ngày 03/12/2026

`DecisionReader` đọc `GET /decisions/{milestoneId}` từ `DECISION_URL` (URL gốc, không gồm
`/api/v1`). Chỉ đọc quyết định đã lưu (`persisted:true`, `dryRun:false`), chuyển tiếp Bearer token
người dùng và `x-request-id` qua audit context của ServiceClient. Timeout 3000 ms, không retry.
Không gọi `POST /evaluations`, không đọc database Decision và không tính lại số tiền.

Đầu vào nội bộ `DecisionExpectation` gồm milestoneId, contractId và evaluationId mà bên gọi
phải xác minh trước. Đây không phải hợp đồng API Execution mới. Chưa có endpoint Execution
cung cấp reservation và evaluationId được ghim nên chưa tạo bên gọi runtime.

Adapter lấy hash ở `reproducibility.decisionSha256`, kiểm định dạng SHA-256; chưa tái tính hash.
Kiểm mọi số tiền nguyên đồng trong giới hạn, payable + penalty = planned; RELEASE có penalty 0.
HOLD/REJECT trả 409 `DECISION_NOT_PAYABLE`; evaluationId đã đổi trả 409 `DECISION_CHANGED`.
Sai hình dạng, ID mốc/hợp đồng, hash hoặc tiền trả 502 `UPSTREAM_ERROR`.
ServiceClient giữ nguyên 4xx, chuyển lỗi hạ tầng thành 502/503/504 và giữ mã lỗi tương ứng.
Đây là hành vi của adapter độc lập, chưa mở rộng endpoint Payment hiện tại.

Quyền đọc Decision là `engine:read`, theo tổ chức đã lưu quyết định. Kết quả do Execution
chấm bằng token tổ chức nhà cung cấp sẽ không tự hiện cho token bên mua: cần TV4 thống nhất
ngữ cảnh người gọi. Không nới quyền hoặc giả danh service để vượt kiểm tra này.

Nguồn mặc định vẫn là `UnavailablePayableMilestoneSource`. Không dùng riêng API
`GET /milestones/{id}/payment-eligibility` làm xác nhận S4: API chỉ đọc, không khóa trạng thái,
không trả evaluationId, không có hợp đồng mở khóa/bù trừ. Frontend giữ
`MILESTONE_ID_VERIFIED=false`. Chi tiết phối hợp và bằng chứng kiểm thử ở
`docs/bao-cao/TV5.md` và `service/integration/TV4_REQUEST.md`.
