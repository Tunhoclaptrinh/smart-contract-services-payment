# TV5 — Phase 2.4, ngày 03/12/2026

## Phase 2.11 — Bank Simulator & F2 preparation (04/12/2026)

### Git và phạm vi

- Fetch Payment trước khi triển khai; nhánh mới `feat/tv5-bank-simulator-f2` tạo riêng từ
  `origin/main=803cecd4c47e0ce771fa6fdf633a223af863625e`. Worktree Phase 2.10 vẫn nguyên trạng ở
  `feat/tv5-payment-evaluation-pin` / `2df9df9f`; không cherry-pick, không sửa Decision hoặc Execution.
- Thêm tiến trình Bank Simulator độc lập, chỉ bind `127.0.0.1`, với GET health/tra cứu, POST
  idempotent theo `Idempotency-Key` và metrics F2. Trạng thái chỉ lưu trong memory process. BankClient
  dùng ServiceClient với timeout 3000 ms, retries 2, breaker 5/10s/10s và bulkhead 5; chưa wire vào
  PaymentOrdersService.
- Payment OpenAPI không đổi; simulator không phải public Payment API hoặc gateway route. Không gọi
  runtime thật, không tạo PaymentOrder, reservation, settlement event hoặc callback.

### Thí nghiệm local

- Slow bank: delay 5000 ms, timeout 3000 ms; client call đầu mất 3134 ms, simulator thấy một kết nối
  đóng khi đang PROCESSING, retry cùng key nhận PENDING; GET sau đó đối soát SETTLED. Một transfer duy
  nhất được tạo.
- Failure rate: 100 giao dịch unique, seed `tv5-f2-seed-2026-12-04`; 70 SETTLED / 30 FAILED, đúng
  30.0%. Sample chạy delay 0 ms để đo riêng outcome ngân hàng.
- Circuit breaker dùng HTTP fault stand-in trả 503 liên tục: CLOSED → OPEN → HALF_OPEN → CLOSED; sau
  5 lỗi upstream, một request bị từ chối khi OPEN và không tới server; thời gian mở quan sát 10009 ms
  trên cấu hình 10000 ms.
- Duplicate: 5 lệnh đồng thời cùng key/payload tạo 1 transfer, có 5 duplicate attempts và 0 duplicate
  settlement. Outcome cuối trong lần chạy này là FAILED, được tra cứu cùng transfer ID.
- Bulkhead: trong 10 lệnh đồng thời, 5 được nhận và 5 bị từ chối trước khi gửi tới simulator.

### Metrics và kiểm tra

- Tổng: 149 simulator requests, 107 unique transfers, 11 duplicate attempts, 0 duplicate settlements;
  76 thành công và 31 thất bại (failure rate tổng 29.0%). Client timeout: 7/23 ServiceClient calls
  (30.4%); client upstream errors: 5/23 (21.7%); breaker rejection: 1/7 breaker calls (14.3%). Các tỷ
  lệ này tách riêng, không gộp bank failures, client errors, timeout, breaker hoặc bulkhead.
- Simulator có 11 response PENDING, sau đó 7 transfer được đối soát cuối; cuối harness còn 0 transfer
  PROCESSING. Đây là số liệu simulator, không phải PaymentOrder.PENDING. File kết quả: `service/integration/f2-results/metrics.json`, `metrics.md`; cách chạy và định nghĩa metrics ở `service/integration/F2_PREPARATION.md`.
- Unit/HTTP stand-in suite: 10 pass, 0 fail; bao gồm idempotency, conflict payload, concurrent duplicate,
  timeout/đối soát, seed reproducibility, breaker, bulkhead, header key/request ID. Harness local chạy
  thành công; không phải F2 E2E hoặc test ngân hàng triển khai thật.

### Giới hạn còn lại

- S4 vẫn chưa làm: TV4 cần reservation/compensation/cancellation và evaluation pinning; TV1 cần service
  identity khi kết nối liên service triển khai. Simulator memory mất dữ liệu khi process restart.
- Không mở MILESTONE_ID_VERIFIED, không đổi PaymentOrder schema, không gắn BankClient vào luồng tạo
  lệnh, không phát payment.settled, không tuyên bố S4/F2 E2E hoàn tất.

## Phase 2.10 — Payment Exact Evaluation Reader (04/12/2026)

### Git và hợp đồng

- Payment `main` được fetch và fast-forward tới `origin/main` `803cecd4c47e0ce771fa6fdf633a223af863625e`;
  nhánh mới `feat/tv5-payment-evaluation-pin` bắt đầu từ commit đó. Worktree TV5 cũ đều sạch và
  được giữ nguyên.
- Đối chiếu Decision PR #11: đang mở, chưa merge. PR bổ sung GET
  `/api/v1/evaluations/{evaluationId}` và `/trace`; route dùng `engine:read`, lọc theo tổ chức và
  trả `404 DECISION_NOT_FOUND` với ID không tồn tại hoặc ngoài tổ chức. Chưa kiểm chứng route trên
  runtime triển khai.

### Phần TV5 triển khai

- `DecisionReader.read()` dùng endpoint exact-by-ID khi expectation có evaluationId hợp lệ UUID;
  kiểm tra response giữ đúng ID, milestoneId, contractId, `persisted=true`, `dryRun=false`, số tiền
  canonical nguyên đồng, `decisionSha256` theo digest hiện có, `factsSha256` đúng định dạng và các
  tham chiếu trusted nếu được truyền. Không tính lại tiền, facts hash hoặc chạy Decision Engine.
- 404 của endpoint exact được giữ nguyên; không thử GET latest. Không có evaluationId thì tiếp tục
  gọi GET `/decisions/{milestoneId}` như read-only preflight cũ. Bearer token và request ID tiếp tục
  được ServiceClient chuyển tiếp.
- Chưa nối ID từ Execution vào `readSnapshot` hoặc luồng confirm/tạo lệnh. Reader là khả năng độc
  lập; không đổi schema PaymentOrder, quyền, flag, hoặc hành vi 503 đang chặn S4. Không thêm trace
  reader; hai route trace của Decision chưa được gọi bởi Payment.

### Kiểm thử và giới hạn

- Test bổ sung dùng HTTP stand-in: exact endpoint thành công; 404 cho thiếu ID và phạm vi tổ chức;
  ID response sai; milestone/contract sai; hash/tiền sai; HOLD/REJECT; timeout/5xx; xác nhận request
  GET duy nhất, không fallback và không gửi POST. DecisionReader suite: 45 pass, 0 fail. Đây không
  phải E2E.
- Node 24.22.3: typecheck, lint, format:check, build, check:base và full `pnpm test` đều đạt.
  Full test: chassis/scripts 79 pass, 4 skip; service/gateway 247 pass, 3 skip; smoke service đạt.
  Skip do thiếu `DATABASE_URL` (3 test) và `BUS_URL` (4 test). OpenAPI Payment không đổi vì không
  thêm API công khai ở Payment.
- API chưa được xác minh runtime thật vì Decision PR #11 chưa merge. Việc wire vào S4 còn phụ thuộc
  TV4 cung cấp evaluationId ghim cùng dữ liệu xác nhận của Execution, và Decision PR #11 được merge/
  triển khai. Không gọi POST `/payment-orders` hoặc `/evaluations`.

## Phase 2.6 — Members runtime read integration

### Git và nguồn API

- Trước sửa Payment worktree sạch tại branch `feat/tv5-payment-phase24`, HEAD
  `36014a34d7d0473146aa68f261a0b3f866db607f`; commit Phase 2.5.2 được bảo toàn.
- Fetch Payment: `origin/main=e65c287e199817022bceff3a82dae84d2d753bc9`; đã là tổ tiên HEAD.
  Fetch Execution: `origin/main=7141aee1ce9588398396793b422f99fbdb1c3c0b`, chứa merge Members
  `448034d23540d256e508ba23dddc0b169990e469`. Không sửa Execution.

### Runtime read path

- `ReadOnlyPayableMilestoneSource.confirm` gọi `readSnapshot`, hiện đọc Execution milestone,
  contract, eligibility, Members theo contractId, rồi Decision. Members response contractId được
  đối chiếu contract của milestone; Decision tiếp tục khớp milestoneId, contractId, plannedVnd.
- Members API chạy qua `ExecutionMembersReader`/`ServiceClient` bằng Bearer token và request ID
  hiện có. Các dòng `userId`, side, duty, milestones và thứ tự được giữ nguyên. Assignment dùng
  BUYER + canonical sequence; SUPPLIER/không khớp/user không có là NOT_ASSIGNED; null scope là
  SCOPE_UNKNOWN. Duty không cấp quyền. SCOPE_UNKNOWN không xác nhận phân công.
- Sau khi đọc hợp lệ, `confirm` vẫn trả 503. Chưa reservation, compensation, cancellation hoặc
  evaluation pin; không tạo Payment Order. `MILESTONE_ID_VERIFIED=false`.

### Kiểm thử và giới hạn

- `execution-members-reader` + `execution-reader`: **89 pass, 0 fail**. HTTP stand-in xác nhận route,
  thứ tự đọc, Bearer token/request ID, BUYER/SUPPLIER, nhiều duty, matched/mismatched sequence,
  null scope, 403/404/timeout và upstream 503.
- `pnpm test`: thành công; Payment service suite **236 pass, 3 skip, 0 fail**. Ba test cần
  `DATABASE_URL` bị skip trong môi trường này; API smoke cũng đạt. Không có `DATABASE_URL` hay
  `BUS_URL` trong môi trường chạy.
- Typecheck, lint, format check, build, `check:base`, `check:docs`, Payment OpenAPI YAML parse và
  xác nhận OpenAPI Members trên Execution main: đạt.
- Kiểm tra health loopback trên gateway/service ports 3000/3005/3006/3007 không thấy runtime đang
  chạy. Vì vậy chưa kiểm thử qua gateway hoặc deployed Execution; các kiểm tra Members dùng
  stand-in, không tuyên bố E2E.
- Chưa cần API Members bổ sung từ TV4. S4 vẫn chờ API reservation/compensation/cancellation và
  cơ chế xác nhận evaluation hiện hành từ Execution/Decision.

## Phase 2.5.2 — Tích hợp Execution Members vào read snapshot

### Git và nguồn API

- Trước sửa: worktree Payment `worktrees/tv5-payment-phase24` sạch, branch
  `feat/tv5-payment-phase24`, HEAD `67dba8b`; commit Phase 2.5.1 được giữ nguyên. Đã tạo inventory
  backup workspace ở `tv5-backup-phase252/`.
- Fetch Payment xong, `origin/main` của Payment là `e65c287e199817022bceff3a82dae84d2d753bc9`.
  Đồng bộ commit đó vào nhánh TV5 bằng merge `7ab3ea6c03d1779ed0454ae1b0e3792699afd0b0`;
  không reset/force và không merge PR.
- Execution là repo khác: `origin/main` vẫn `afe30013dbe5d1411308c3bce61a6b959e6c255c`.
  API Members/OpenAPI nằm trên `feat/execution-members` tại
  `3527e27b546847b04ea0f0fe2078b0a38ad09f77`, chưa phải tổ tiên của Execution `origin/main`.
  Không sửa repo Execution.

### Tích hợp đã làm

- Thêm read snapshot composer ghép GET milestone/contract/eligibility, Members theo contractId,
  và Decision theo milestoneId bằng bearer token hiện hành. Reader Members chuyển tiếp
  `x-request-id`, URL-encode contractId, không retry; contractId mismatch bị từ chối.
- Read snapshot giữ nguyên mọi dòng thành viên và các trường `userId`, `side`, `duty`, `milestones`
  (kể cả null/thứ tự/nhiều duty). Phân loại scope dùng sequence của milestone: BUYER khớp là
  ASSIGNED; sequence không có là NOT_ASSIGNED; `milestones: null` là SCOPE_UNKNOWN. SUPPLIER không
  được phân loại thành BUYER assignment.
- Assignment chỉ là metadata phân công, không cấp `payments:transfer`, không thay guard hiện có,
  không suy diễn từ duty hoặc pending. Vì route chưa có trên Execution main, runtime `confirm`
  chưa gọi Members; sau các lần đọc hiện có vẫn trả 503. Không tạo Order/reservation hay gọi POST.

### Kiểm chứng và giới hạn

- API Members được đối chiếu với OpenAPI và commit TV4. Kiểm thử dùng HTTP stand-in vì route chưa
  có trên Execution main; chưa kiểm chứng runtime thật/E2E liên service.
- Bốn suite GET-only (`execution-members-reader`, `execution-reader`, `decision-reader`,
  `payment-read`): **124 pass, 0 fail**. Có BUYER EXECUTOR/APPROVER/REPRESENTATIVE, SUPPLIER,
  nhiều duty, null duty/scope, sequence match/mismatch, response lỗi/malformed, timeout, token và
  request ID. Lần chạy sandbox đầu bị `EPERM` khi bind loopback; chạy lại với loopback access đạt.
- Typecheck, lint, format check, build, `check:base`, `check:docs` và parse YAML của Payment OpenAPI
  cùng TV4 branch OpenAPI: đạt. Full `pnpm test` chưa chạy vì repo có HTTP test POST
  `/payment-orders`; không chạy để giữ đúng giới hạn phase.
- Dependency còn thiếu: TV4 cần đưa route/OpenAPI lên Execution main và xác minh runtime quyền
  `contracts:read`, phạm vi hợp đồng, 403/404/timeout. Chưa có API S4 để khóa/đối soát/hoàn tác,
  cũng chưa có `evaluationId` hiện hành được đồng bộ từ Execution/decision.made; đây là chặn tạo lệnh.

## Phase 2.5.1 — Members read hardening

### Git, base và bảo toàn

- Kiểm tra status của 16 repo/worktree tại workspace; có 3 nơi dirty cũ và 116 untracked files.
  Sao lưu working/staged patch, danh sách untracked và archive vào `tv5-backup-phase251/`; không
  sửa các repo/worktree dirty của Decision và frontend.
- Payment `origin/main`: `ab612185c448ffb8a7abe2cc80825a46c695c757`; nhánh TV5 local ở
  `feat/tv5-payment-phase24`, có merge commit `f82002e` đồng bộ main. PR #8 đang mở, remote head
  `e8f5dd4`; không merge PR. Phase 2.5.1 được chuẩn bị trên cùng nhánh, kế tiếp commit nền `f82002e`.
- Execution `origin/main`: `afe30013dbe5d1411308c3bce61a6b959e6c255c`; Decision:
  `f4b41886a107bdcf00cda3fcb239cb2367c19480`; repo cha: `df691da61f86b304353fef9ecb12e4fd802b2869`;
  frontend: `09a7867e3846440a352aefb89bc2229463f8bcca`. Fetch không làm đổi working tree của các repo khác.
- Backup trước khi code ở `tv5-backup-phase251/`; Phase 2.4 code commit `311f893` vẫn là tổ tiên.

### Members API: trạng thái nguồn và phần TV5 làm

- Kiểm tra Execution main controller/OpenAPI tại `afe3001`: không có
  `GET /executions/{contractId}/members`. Các branch refs đã fetch (`feat/execution-openapi`,
  `feat/execution-workflow`, `core/sync-base-vnd`) cũng không có route; repo hiện chỉ có worktree
  `main`, không thấy branch local TV4 chứa API. GitHub search PR Members không có kết quả.
- Thêm `ExecutionMembersReader` GET-only như adapter độc lập để sẵn sàng nối sau khi API được merge.
  Kiểm response contractId, cấu trúc members, userId/side/duty/milestones; không sửa chuỗi hoặc
  thứ tự, giữ duty/milestones null và giữ nguyên sequence. Members rỗng hợp lệ.
- Thêm `buyerAssignment`: chỉ sequence BUYER khớp là `ASSIGNED`; sequence khác/user vắng/SUPPLIER
  là `NOT_ASSIGNED`; `milestones:null` là `SCOPE_UNKNOWN`. duty không tạo quyền. Hàm chỉ phân loại,
  không tự đổi authorization policy.
- `ExecutionReader` trả thêm sequence gốc để đối chiếu members; không tự tạo milestoneId.
- Reader chưa wire vào `ReadOnlyPayableMilestoneSource`: route chưa tồn tại trên main, semantics
  `milestones:null` chưa được TV4 xác nhận, và chưa chốt Finance Approver bắt buộc là member BUYER
  hay chỉ cần payments:transfer + đúng org. Không thay permission guard hoặc schema PaymentOrder.

### Permission và tính nhất quán

- Payment vẫn yêu cầu `payments:transfer` qua guard hiện tại; Execution đọc bằng Bearer token của
  user và kiểm contracts:read/phạm vi/buyer. Test hiện có kiểm 403 khi role thiếu quyền và
  `BUYER_ONLY` khi organization không khớp. Không cấp thêm quyền, không dùng duty thay permission.
- Test adapter kiểm 403/404/timeout, members rỗng, BUYER/SUPPLIER, user không có trong members,
  sequence khớp/không khớp, duty null, milestones null, contractId sai và field thiếu. Đây đều là
  HTTP stand-in, không phải runtime Execution.
- DecisionReader hiện kiểm persisted evaluation, milestone/contract/plannedVnd, số tiền chuỗi đồng,
  decision digest và hash tham chiếu nếu caller có; không gọi POST evaluations. Execution chưa cung
  cấp evaluationId được pin, nên kết quả latest chưa thể chứng minh là evaluation hiện hành.
- Không tạo order, không POST `/payment-orders`, không triển khai S3/S4, không sửa Execution,
  Decision Engine, fixtures demo, chassis, scripts hoặc frontend. `MILESTONE_ID_VERIFIED=false`.

### Kiểm tra Phase 2.5.1

- Typecheck, lint và build: đạt; format check ban đầu bắt lỗi format test mới, đã format lại.
- Bốn suite đọc (`execution-members-reader`, `execution-reader`, `decision-reader`, `payment-read`):
  **117 pass, 0 fail**. HTTP stand-in cần quyền bind loopback; lần chạy đầu bị sandbox chặn `EPERM`,
  lần chạy lại được cho phép và đạt. Không gọi POST endpoint; test source kiểm không ghi order,
  audit hay outbox.
- Full `pnpm test` chưa chạy vì suite cũ gửi POST `/payment-orders`. Workflow CI hiện tại cũng chạy
  full suite/API smoke và sẽ POST vào test server dùng `FakeSource`; để giữ đúng cấm POST của phase
  này, chưa push commit nhằm không kích hoạt workflow đó. Vì vậy CI Phase 2.5.1 đang BLOCKED cho tới
  khi pipeline có mode kiểm tra GET-only được nhóm cho phép. OpenAPI Execution route Members chưa có
  để xác thực; không thêm schema giả.
- Runtime thật của Members chưa kiểm chứng vì route không có trong Execution main. Không tuyên bố
  E2E, không thay đổi demo hoặc account.
- Cần TV4 đưa route + OpenAPI lên main, kiểm runtime 200/403/404/timeout và chốt null semantics,
  assignment sequence, membership policy; sau đó TV5 mới wire vào source/mapping và test cross-service.

## Phase 2.5 — kết quả mới nhất

### Git, commit nền và bảo toàn

PR #7 (Phase 2.4) đã merge vào `main` tại `ab612185c448ffb8a7abe2cc80825a46c695c757`, với
head `311f8936f7d92bfb48418049e99af341d358ca0f`. Phase 2.5 được commit thành
`3ff3916134fbcddc993368da0d9bc2b6b35a5870` trên nhánh `feat/tv5-payment-phase24` và đã push.
Nó chưa được merge vào `main`; hiện PR #8 đang review phần Phase 2.5. PR #6 của phần DecisionReader
cũ đã được gộp có chọn lọc vào PR #7 trước đó.

Đã fetch origin của Payment/Execution/Decision/repo cha/frontend trước Phase 2.5. Payment main
lúc bắt đầu là `25e66ba`; sau khi PR #7 merge, main hiện là `ab612185`, bao gồm commit Phase 2.4.
Phase 2.5 diff chỉ gồm commit mới trên nhánh đã push; merge-base với main hiện tại là commit Phase 2.4.

| Repo | origin/main đối chiếu Phase 2.5 |
| --- | --- |
| Payment (main lúc bắt đầu Phase 2.5) | 25e66ba09435792c739f0960cfb75c0aa67169f7 |
| Execution | afe30013dbe5d1411308c3bce61a6b959e6c255c |
| Decision | f4b41886a107bdcf00cda3fcb239cb2367c19480 |
| Repo cha | 06e8d467b1c88cdf9726b64b3b46822aa8b36409 |
| Frontend | 43342e61de2de1ebbb2aebf8dd9b3d03f3ea9fe9 |

Sao lưu 16 repo/worktree tại tv5-backup-phase25 ở gốc workspace: inventory có HEAD, main, status,
remotes và worktree list; working.patch, staged.patch, untracked.json và archive untracked.
Đã so SHA-256 archive với file thường. Không reset/clean/xóa worktree hay thay đổi code dirty cũ.
Các thay đổi Phase 2.5 chỉ nằm ở Payment service/** và báo cáo này.

### TV5 bổ sung

- DecisionReader kiểm factsSha256 bắt buộc và các trường đầu vào digest, không tự điền khi thiếu.
- Tái tính decisionSha256 từ tập trường công bố ở OpenAPI/Decision persistence.decision_digest;
  dùng canonical/sha256 sẵn có của chassis. Không chạy engine hoặc tính lại tiền phạt.
- Hash trả về sai nội dung: 502 DECISION_HASH_MISMATCH. Sai milestone/contract/plannedVnd trả
  DECISION_MILESTONE_MISMATCH, DECISION_CONTRACT_MISMATCH, DECISION_PLANNED_AMOUNT_MISMATCH.
- Hash decision/facts tham chiếu khác trả 409 DECISION_CHANGED; evaluationId kỳ vọng cũng phải
  bằng bản GET latest. Các tham chiếu nội bộ không được lấy từ request Payment.
- Hiện Execution chưa pin evaluationId/hash nên preflight chưa có tham chiếu đó. Không tuyên bố
  xác nhận current evaluation xuyên service hoặc khóa atomic. factsSha256 chỉ kiểm định dạng/
  tham chiếu, không thể tái tính từ facts đầu ra thay cho gói đầu vào đầy đủ.
- ruleSet version lấy ở reproducibility.ruleSet.version, không có trường ruleSetVersion cấp cao
  của Evaluation; decisionSha256 lấy ở reproducibility, không giả định nằm trong event decision.made.
- Không đổi ExecutionReader, idempotency, trạng thái mốc, members, quyền hay cơ chế ghi S4.
- MILESTONE_ID_VERIFIED=false. Không gọi POST /payment-orders. Không tạo lệnh hoặc consumer/facts adapter.

### API xác minh source/OpenAPI

Đọc đối chiếu source main: Execution executions.controller/service, milestones/contractRow;
Decision routers/evaluations, persistence/storage và OpenAPI; Payment controller/DTO/service,
ServiceClient, OpenAPI và route GET. Canonical ID không đổi/cắt/chuẩn hóa; URL-encode trong path.

| API | Source/OpenAPI | Runtime stack local hiện có |
| --- | --- | --- |
| GET /milestones/{id} | có; data.id và contractId | 404 Cannot GET với MS0415, APP-HTTP-1:1, MS0020 |
| GET /executions/{contractId} | có; contract.buyer.id, milestones | 404 Cannot GET với CT0104, APP-HTTP-1, CT0005 |
| GET /milestones/{id}/payment-eligibility | có; milestoneId, contractId, status, eligible | 404 Cannot GET với demo/import |
| GET /decisions/{id} | có; latest Evaluation trong tổ chức JWT | 404 NOT_FOUND với demo/import |
| GET /decisions/{id}/trace | có; data là trace trực tiếp | 404 NOT_FOUND với MS0415 |
| GET /payment-orders | có; phân trang, payments:transfer | 403 PERMISSION_DENIED bằng owner hiện có |
| GET /payment-orders/{id} | có; bản ghi theo tổ chức | 403 PERMISSION_DENIED bằng owner hiện có |

Đây là request HTTP thật qua gateway localhost:3000, dùng tài khoản owner demo đã tồn tại;
đăng nhập bằng auth/demo-login, không đổi dữ liệu demo hoặc cấp quyền. Danh sách demo không có
FINANCE_APPROVER. Không tự tạo tài khoản/tăng quyền để vượt 403. Token không lưu trong evidence.
Gateway health 200 báo upstream ok nhưng route business chưa khả dụng; không coi health là E2E.
Chưa xác định commit các image trong stack đang chạy, không khẳng định nó là bản main vừa fetch.
Adapter local mới cũng được gọi tới gateway thật: ExecutionReader giữ lỗi 404 Cannot GET;
DecisionReader giữ lỗi 404 NOT_FOUND. Chưa có response persisted Evaluation thật để so schema/hash
trên stack này. Không sửa service khác hoặc rebuild/thay stack hiện có để né blocker.

Main Execution chưa có route /executions/{id}/members; GET kiểm tra trên stack cũng 404.
Chưa có route/schema /executions/summary, không sử dụng endpoint này. Không tạo members adapter
cho API mới chỉ được đề xuất, không suy members từ pending.subject/duty/chứng từ.

### Kiểm thử Phase 2.5 và giới hạn

- Typecheck, lint, format:check và build: đạt trên mã mới.
- Chạy chính xác ba suite đọc: decision-reader.test.mjs, execution-reader.test.mjs,
  payment-read.test.mjs: **92 pass, 0 fail, 0 skip**. 91 ca adapter/nguồn đọc dùng HTTP stand-in;
  1 ca Payment HTTP GET thật trên kho file tạm kiểm health/list/detail, 401/403/404 và không có lệnh.
- Actor/JWT ở Payment test là fixture cô lập, không cấp quyền trên Identity/demo thật.
- Các ca OrdersService trong suite đọc có gọi hàm create nhưng nguồn luôn từ chối; không POST
  endpoint và kiểm kho không có order/outbox/audit tạo lệnh. Không tạo lệnh thành công trong lượt này.
- Không chạy pnpm test toàn bộ: các suite cũ có POST /payment-orders với FakeSource, trái giới hạn
  Phase 2.5. Không tái nhận 187 test Phase 2.4 hay CI cũ là kết quả của mã Phase 2.5.
- Hash golden 213fa875... được tính trực tiếp bằng Decision main decision_digest cho fixture cố định;
  đây là đối chiếu thuật toán giữa ngôn ngữ, không phải evaluation đã lưu trên deployment.
- OpenAPI Payment/Execution/Decision parse YAML, resolve toàn bộ local/external file refs và check
  JSON Schema component đạt. Không nhận đây là kiểm chứng mọi response thành công trên runtime.
- Docker image tv5-payment-phase25:review build đạt; chạy production Payment với PostgreSQL mới
  trong network tạm riêng, không shared volume/stack; GET health 200 storage=postgres. Container/
  network tạm đã dọn. Không tạo lệnh hoặc chấm evaluation. Health này không chứng minh S4.
- Lần test đầu 87/90 vì thứ tự trả lỗi hash/dữ liệu; đã sửa, kiểm lại 92/92. Bộ resolve refs ban đầu
  chỉ hỗ trợ local pointer, sau đó kiểm đầy đủ cả file refs của Execution. Không sửa chassis/scripts.
- Tại lần kiểm tra đó chưa có workflow run cho SHA Phase 2.5; sau đó PR #8 đã được mở. CI status mới
  cần xem tại PR #8; không nhận CI 311f893 làm kết quả Phase 2.5.

### BLOCKED và người phụ trách

| Việc | Chủ thể cần xử lý |
| --- | --- |
| Xác nhận/cập nhật môi trường test đang chạy để có route Execution/Decision của main | Nhóm trưởng và TV4/người vận hành |
| Tài khoản tài chính bên mua là thành viên hợp đồng để kiểm happy path, không đổi quyền trong lượt này | Nhóm trưởng/Identity và TV4 |
| Facts → Decision, nhận decision.made, pin evaluationId/hash và trạng thái hiện hành | TV4 |
| Hợp đồng members có userId/side/duty đã xác thực | TV4; nhóm trưởng chốt ma trận quyền nếu cần |
| Reservation/tra cứu timeout/confirmation/rollback S4 | TV4 + TV5 sau khi chốt API, ngoài Phase 2.5 |
| Test xuyên service demo/import với cùng ID và evaluation bên mua | TV4 + TV5 khi môi trường/API sẵn sàng |

Phần nhóm trưởng (engine/persistence/ruleSet) và TV4 (Execution API/quyền) giữ nguyên, không nhận
là đóng góp TV5. Các kết quả Phase 2.4 dưới đây được giữ làm lịch sử, không thay cho bằng chứng
Phase 2.5.

## Kết quả và phạm vi đóng góp

Nhóm trưởng làm Decision Engine, persistence, decision.made và Rule Set phiên bản. TV4 làm
API Execution đọc milestone/contract/eligibility, scope và canonical ID. TV5 làm adapter đọc
Execution/Decision trong Payment, kiểm dữ liệu và test; không nhận phần của nhóm trưởng/TV4.

Nguồn mặc định ReadOnlyPayableMilestoneSource đã nối đọc qua ServiceClient, nhưng không thể trả
PayableMilestone hoặc ghi lệnh mới: eligible=false trả 409; upstream lỗi giữ mã; đọc đủ và
RELEASE/PENALTY hợp lệ vẫn 503 vì thiếu S4 và members. Không sửa engine, Execution, Contract,
chassis, scripts, frontend hoặc CHANGELOG.md chung. Không mở rộng sang ngân hàng.

## Bảo toàn và cập nhật main

Kiểm status và sao lưu patch/staged/untracked của 15 repo/worktree hiện có vào
`tv5-backup-phase24/` ở gốc workspace. Kiểm SHA-256 từng file thường trong archive untracked.
Không reset/clean/stash/ghi đè code cũ. Fetch 6 repo theo yêu cầu; main chưa đổi so với phase trước.

| Repo tham chiếu | origin/main |
| --- | --- |
| Payment | 25e66ba09435792c739f0960cfb75c0aa67169f7 |
| Execution | afe30013dbe5d1411308c3bce61a6b959e6c255c |
| Decision | f4b41886a107bdcf00cda3fcb239cb2367c19480 |
| Contract | 2d72399385205b3735e28a5b9c532b2dec6edda4 |
| Repo cha | 06e8d467b1c88cdf9726b64b3b46822aa8b36409 |
| Frontend | 43342e61de2de1ebbb2aebf8dd9b3d03f3ea9fe9 |

Worktree mới `worktrees/tv5-payment-phase24`, nhánh `feat/tv5-payment-phase24` từ origin/main.
Không merge/cherry-pick nhánh cũ. DecisionReader/test phase trước được đọc, chuyển có chọn lọc và
bổ sung kiểm ruleSet cùng plannedVnd. Nhánh phase trước vẫn giữ nguyên, phần tương ứng sẽ trùng
nếu sau này merge cả hai PR; dùng Phase 2.4 là bản kế tiếp đầy đủ của adapter.

## Hợp đồng và kiểm tra dữ liệu

Giữ ID gốc: demo MS0415, import APP-HTTP-1:1, Data Pack MS0020. Không tự ghép, không đổi chuỗi;
chỉ encodeURIComponent khi tạo path. Milestone.id và eligibility.milestoneId phải khớp đầu vào,
contractId phải khớp mọi bước; mốc phải xuất hiện đúng một lần trong contract.milestones.

Milestone kiểm sequence, type/name, dạng dueDate, plannedVnd, enum status và pending với
key/kind/state/side/subject. Buyer lấy từ contract.buyer.id; đối chiếu actor.organizationId từ JWT.
Không tin tổ chức/frontend hoặc suy ra members từ pending.subject. Snapshot đọc đủ điều kiện
phải khớp status/plannedVnd và lifecycle ACTIVE. Đây không phải atomic snapshot hoặc reservation.

EXECUTION_URL/DECISION_URL là URL gốc, không kèm /api/v1. Mỗi GET timeout 3000 ms, retries=0;
ServiceClient chuyển tiếp token người dùng và x-request-id. Không POST upstream hoặc đọc DB khác.

Decision đọc GET /decisions/{id}, không gọi POST /evaluations. Kiểm persisted=true, dryRun=false,
evaluationId UUID, ID mốc/hợp đồng, amounts.plannedVnd khớp Execution, payableVnd/penaltyVnd,
paysOut, reproducibility.ruleSet.id/version/sha256 và reproducibility.decisionSha256. Hash mới kiểm
định dạng, chưa tái tính checksum. Không dùng rawPenaltyVnd. trace.penalty.exact/confidence không tính tiền.

Tiền kiểm chuỗi nguyên đồng chuẩn, không quá MAX_CONTRACT_VND=1000000000000; kiểm bất biến bằng
BigInt, không đổi sang Number hoặc làm tròn. Số 9007199254740993 vượt Number.MAX_SAFE_INTEGER và
trần hợp đồng nên bị từ chối 502 nguyên vẹn, không sửa trần chung để chấp nhận.

Preflight chưa có evaluationId do Execution pin. Adapter có thể đối chiếu ID kỳ vọng khi tương lai
có reservation, nhưng hiện chỉ đọc bản mới nhất theo tổ chức token và luôn chặn S4.

## Quyền và idempotency

Payment controller giữ payments:transfer; Execution kiểm contracts:read, membership/phạm vi,
BUYER và payments:transfer ở eligibility; Decision kiểm engine:read theo tổ chức JWT. Token
FINANCE_APPROVER BUYER trong danh sách hợp đồng là tài khoản tham chiếu theo TV4. Test stand-in
xác nhận header và giữ lỗi 403; chưa chứng minh các quyền này trên môi trường triển khai.

Không sửa IdempotencyStore/interceptor hoặc unique index. Các test cũ tiếp tục kiểm cùng key/cùng
body, body khác, key mới/cùng mốc, gọi đồng thời, quyền và crash. Nguồn đọc mới luôn từ chối trước
transaction tạo lệnh. Integration test gọi OrdersService trực tiếp với Repository thật (file),
kiểm payments/audit/outbox không có bản ghi mới sau đọc đủ, không đủ điều kiện hoặc upstream lỗi,
kể cả ba lần gọi đồng thời. Những ca trực tiếp này không đi qua interceptor; idempotency HTTP
được kiểm riêng bằng bộ test sẵn có dùng FakeSource, không nhận đó là S4 đã hoàn thiện.

## Test và bằng chứng

Các HTTP stand-in phản ánh hợp đồng đã đối chiếu source/OpenAPI, không giả là deployment E2E.
Ghi request thực của adapter, kiểm GET/path encoded/token/requestId và số lần gọi (không retry);
kiểm response hoặc HttpException status/code. Có ca demo/import/seed, mismatch, enum/pending,
RELEASE/PENALTY/HOLD, thiếu Decision/evaluation/hash/bộ luật, tiền sai/lớn, 401/403/404/503/504.
Test runtime mặc định chỉ GET upstream; không POST /payment-orders trên deployment.

Đã chạy pnpm typecheck, lint, format:check và pnpm test (có build): Payment 187 pass/3 skip;
chassis/scripts 79 pass/4 skip; smoke API đạt. 82 ca adapter mới so với main (32 Decision đã chuẩn
bị ở phase trước, 50 Execution/nguồn đọc và Repository mới). Các ca PostgreSQL/RabbitMQ bỏ qua
khi thiếu DATABASE_URL/BUS_URL; không nhận là đã pass tại local. OpenAPI parse YAML, 25 local
$ref và JSON Schema 2020-12 hợp lệ, có phản hồi 504. Giữ nguyên cả ba repo/worktree dirty ban đầu,
đã so lại patch và file untracked sau khi làm. Chưa chạy E2E deployment.

CI được ghi tại bản bàn giao `tv5-handover-phase24/` ngoài repo; không tự báo pass
cho bước chưa chạy. Frontend không thay đổi, MILESTONE_ID_VERIFIED vẫn false.

## Phần còn thiếu

TV4 xác nhận chưa gửi facts, chưa nhận decision.made; import đủ điều kiện có thể vẫn
PENDING_EVALUATION. Chưa có API members/duty, atomic lock/PAYMENT_REQUESTED, evaluation pinning,
tra cứu timeout và rollback/compensation. GET eligibility không xác nhận evaluationId.

Chưa có test đi qua Execution → facts → persisted evaluation → GET Decision → event với cùng ID,
cho demo/import và token bên mua. Chưa có kiểm thử liên service trên deployment/gateway, rollback
S4 hoặc đối soát kết quả chưa rõ. Không bật flag, không giả thành viên hoặc phát sự kiện thành công.

## File thay đổi và bước tiếp

- service/src/app.ts (nguồn mặc định chỉ đọc)
- service/src/payment-orders/payable-milestone-source.ts
- service/src/payment-orders/execution-reader.ts
- service/src/payment-orders/decision-reader.ts
- service/test/execution-reader.test.mjs
- service/test/decision-reader.test.mjs
- service/openapi.yaml, service/SERVICE.md, service/CHANGELOG.md
- service/integration/TV4_FOLLOWUP.md và docs/bao-cao/TV5.md

Yêu cầu TV4 đã soạn trong TV4_FOLLOWUP.md, chưa gửi thay người dùng. Khi có hợp đồng mới:
fetch main, đối chiếu API đã merge rồi làm reservation/members/pinning/bù trừ; chạy gateway E2E;
chỉ bật flag sau bằng chứng mapping đầy đủ. Không tự merge PR.

## Phase 2.17 — Payment Recovery & Durability

### Kiến trúc Recovery & Mở rộng payOS

1. **Durable Bank Simulator (`bank-simulator-repository.ts`, `bank-simulator.ts`, `main.ts`)**:
   - Lưu trữ bền vững trên PostgreSQL trong schema riêng `bank_simulator` (`bank_transfers`) với
     unique constraint trên `idempotency_key` và `order_id`, lưu `transfer_id`, `request_hash`,
     `amount_vnd`, `status`, `bank_reference` và `scheduled_complete_at`.
   - Giao dịch `PROCESSING` được tự động hoàn tất theo `scheduled_complete_at` sau khi simulator
     restart; cùng key/body trả replay, cùng key khác body trả `409 IDEMPOTENCY_KEY_REUSED`.
   - Giữ `MemoryBankSimulatorRepository` cho unit test; khi cấu hình PostgreSQL lỗi thì fail-fast,
     không tự động fallback sang memory.
2. **BankProvider Abstraction (`bank-provider.ts`, `bank-transfers.service.ts`)**:
   - `BankProvider` tách contract `transfer` / `byIdempotencyKey` khỏi `BankClient`.
   - `SimulatorBankProvider` là implementation duy nhất trong Phase 2.17 (`BANK_PROVIDER=SIMULATOR`,
     `LIVE_PAYOUT_ENABLED=false`). Các cấu hình `PAYOS` hoặc `LIVE_PAYOUT_ENABLED=true` bị từ chối
     fail-closed.
   - `TransferIntent` lưu cố định `provider`; mọi thao tác `dispatch`/`reconcile`/`retry` kiểm tra
     khớp provider (`409 BANK_PROVIDER_MISMATCH`), không đổi provider giữa chừng và không fallback
     giữa các provider khi kết quả chưa xác định.
   - Điểm mở rộng Phase 2.18: triển khai `PayOSBankProvider extends BankProvider` và đăng ký trong
     `resolveBankProvider` khi `LIVE_PAYOUT_ENABLED=true` và có credential hợp lệ (không lưu trong Git).
3. **Automatic Reconciliation (`payment-recovery.worker.ts`, `payment-orders.service.ts`)**:
   - Xử lý định kỳ và theo `reconcileOnce()` cho cả `payment-reservation-intents` (`RESERVING`,
     `ORDER_COMMITTED`, `CONFIRMATION_PENDING`, `CANCELLATION_PENDING`) và `bank-transfer-intents`
     (`PENDING`, `PROCESSING`).
   - Dùng `X-Payment-Key` nội bộ và `recoverySystemActor` (`permissions: []`), không lưu JWT người
     dùng hết hạn và không tự cấp quyền.
   - Cơ chế an toàn: claim lease atomic (`recoveryLeaseOwner`, `recoveryLeaseUntil`) chống nhiều
     worker xử lý trùng, tự phục hồi stale lock khi lease hết hạn, luôn `GET` tra cứu trước khi gửi
     lại cùng key/body, exponential backoff (`baseBackoffMs * 2^(attempts - 1)`), retry có giới hạn
     (`maxAttempts`). Hết retry vẫn chưa rõ kết quả -> `MANUAL_RECONCILIATION_REQUIRED`, tuyệt đối
     không tự đánh dấu `FAILED`.

### Kiểm thử Crash Recovery

Đã kiểm chứng 12 kịch bản recovery & durability (0 giao dịch trùng, 0 terminal event trùng):
Payment chết sau khi gửi bank request; Bank Simulator chết sau khi commit (PostgreSQL); Payment
nhận `SETTLED` nhưng chết trước khi lưu DB; RabbitMQ mất kết nối; `OutboxRelay` restart;
concurrent reconciliation; concurrent bank transfer; worker chết khi đang giữ lock (stale lock
recovery); PostgreSQL rollback; replay terminal event; notification deduplication qua `AuditService`;
và tenant isolation.

## Phase 2.18 — Real Bank Provider Integration (payOS Payout API v1)

### Cấu hình, Credentials & An toàn Live Payout
- Mặc định: `BANK_PROVIDER=SIMULATOR`, `LIVE_PAYOUT_ENABLED=false`.
- Biến môi trường payOS (placeholder trong `service/.env.example`, không lưu secret trong Git):
  `PAYOS_CLIENT_ID`, `PAYOS_API_KEY`, `PAYOS_CHECKSUM_KEY`, `PAYOS_TIMEOUT_MS`,
  `LIVE_PAYOUT_MAX_AMOUNT_VND`, `LIVE_PAYOUT_DAILY_LIMIT_VND`.
- Điều kiện bắt buộc để chi thật: `LIVE_PAYOUT_ENABLED=true`, `BANK_PROVIDER=PAYOS`, đủ credentials,
  `FINANCE_APPROVER` có `payments:transfer`, S4 reservation `CONFIRMED`, pinned Decision hợp lệ,
  `BeneficiarySnapshot` `VERIFIED` khác tổ chức bên mua, không dùng `DEMO_LOGIN=true` hay dữ liệu
  demo/mock, đạt hạn mức từng lệnh và hạn mức ngày atomic (`live-payout-daily-usage`).

### Ánh xạ trạng thái & Recovery payOS
- Chỉ `SETTLED` khi `transactions[].state === "SUCCEEDED"` và khớp `referenceId`, `amount`, `toBin`,
  `toAccountNumber`. `approvalState` hoàn tất nhưng chưa có giao dịch `SUCCEEDED` vẫn giữ `PROCESSING`.
- Recovery ưu tiên `GET /v1/payouts/{id}` theo `providerPayoutId`, sau đó `GET /v1/payouts?referenceId=...`.
  Timeout / 429 / 5xx hoặc lookup rỗng sau khi đã gửi (`attempts > 0`) không tạo lệnh thay thế;
  hết số lần thử sẽ chuyển `MANUAL_RECONCILIATION_REQUIRED`.
- Giới hạn hiện tại: chưa nối nguồn `BeneficiaryDirectory` thật từ Contract/Identity và chưa chạy
  kiểm thử với môi trường payOS thật. Quy trình kiểm thử live có kiểm soát sau này: cấp credentials
  qua secret manager, nối `BeneficiaryDirectory` thật, đặt `LIVE_PAYOUT_MAX_AMOUNT_VND` nhỏ, bật
  `LIVE_PAYOUT_ENABLED=true` và `BANK_PROVIDER=PAYOS` trên môi trường staging riêng với một lệnh thử.

### Đối chiếu Live Provider & Hardening (Phase 2.18)
- **A. Kết quả kiểm thử độc lập bằng `@payos/node` SDK (chủ dự án thực hiện)**:
  - Payout thật 2,000 VND (`batch_4d2ea0da5f684c1f963b20e0bd4b0d0a`, reference `tv5_1796732871297`):
    `approvalState: COMPLETED`, `transactionState: SUCCEEDED`, số dư 20,000 VND -> 18,000 VND, lookup read-only thành công.
  - Lỗi nghiệp vụ HTTP 200 `code: "607"` (*Tai khoan dich khong hop le*) bị từ chối và không làm thay đổi số dư; HTTP 403 do IP whitelist cũ được khắc phục sau khi cập nhật IP whitelist.
- **B. Nâng cấp Adapter (`PayOSClient`, `PayOSBankProvider`)**:
  - Xác minh chữ ký phản hồi qua HTTP header `x-signature` trên `data` (khớp `@payos/node`), từ chối thiếu/sai chữ ký.
  - Phân tách rõ HTTP 200 `code: "607"`, HTTP 401/403/404, 429, 5xx / Cloudflare HTML và timeout.
  - Phát hiện trùng `referenceId`, giữ non-terminal khi trạng thái mâu thuẫn (`tx=SUCCEEDED` nhưng `approval!=COMPLETED`) hoặc `approvalState=COMPLETED` chưa có giao dịch, xử lý `RECEIVED`/`PROCESSING`/`ON_HOLD`/`CANCELLED`/`REVERSED`/`FAILED`.
- **C. Kiểm chứng read-only qua Custom Adapter (`service/scripts/verify-payos-readonly.mjs`)**:
  - Chủ dự án đã chạy thành công trên môi trường thật với `LIVE_PAYOUT_ENABLED=false` (không tạo payout mới):
    `BALANCE CHECK: PASS (18000 VND)`, `PAYOUT LOOKUP BY ID: PASS`, `PAYOUT LOOKUP BY REFERENCE: PASS`,
    `STATUS MAPPING: PASS`, `PAYOS ADAPTER CONNECTION: PASS`, `RESPONSE SIGNATURE: PASS`,
    `TRANSACTION STATE: SUCCEEDED`, `INTERNAL STATUS: SETTLED`, `AMOUNT: 2000 VND`.
- **D. Phân tách trạng thái & Các điều kiện còn lại trước Live E2E đầy đủ**:
  - 1. Official SDK real payout: **PASS** (2,000 VND, `COMPLETED` / `SUCCEEDED`).
  - 2. Custom client live read-only verification: **PASS** (18,000 VND balance, ID & reference lookup, `x-signature` header).
  - 3. Internal status mapping: **PASS** (`SUCCEEDED` -> `SETTLED`).
  - 4. Full Payment Service live payout E2E: **NOT RUN**.
  - Các blocker còn lại: (1) tích hợp `BeneficiaryDirectory` thật từ Contract/Identity (hiện fail-closed); (2) ràng buộc quyền sở hữu kênh chi theo tổ chức (`organization funding-channel ownership`); (3) kiểm thử E2E qua API Gateway đầy đủ; (4) phân quyền/phê duyệt live payout đã xác thực.
