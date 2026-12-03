# TV5 — Phase 2.4, ngày 03/12/2026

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
