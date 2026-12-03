# TV5 — Decision và Payment, cập nhật 03/12/2026

## Phạm vi và đóng góp

Nhóm trưởng đã triển khai và merge Decision Engine, lưu evaluation/trace, transactional outbox,
sự kiện decision.made, bộ luật có phiên bản. Không nhận những phần này là công việc TV5 trong đợt
này và không triển khai lại. Web Tổng quan, Mốc, Ký và Duyệt thanh toán đã có trên main.

TV5 đợt này: bảo toàn trạng thái local, cập nhật main, rà soát hợp đồng, thêm DecisionReader độc lập
trong Payment và kiểm thử HTTP adapter, ghi yêu cầu phối hợp TV4. Payment trước đó đã có tạo/đọc lệnh,
idempotency theo người/tổ chức, transaction audit/outbox và unique index theo milestone.
Không thay lại cấu trúc các phần đang có này.

**Chưa hoàn thành S4 hoặc mở tạo lệnh thật.** Nguồn runtime vẫn từ chối 503. Không sửa Execution,
engine Decision, chassis, scripts hoặc tài liệu chung. Không mở rộng sang nghiệp vụ ngân hàng.

## Kiểm kê và bảo toàn

Bản sao ngoài các repo: `tv5-backup-20261203/` ở gốc workspace. Mỗi repo/worktree có inventory
(remote, trạng thái, worktree list, HEAD, main), working.patch, staged.patch và danh sách untracked.
Repo có untracked được lưu thêm untracked.tar.gz; so SHA-256 từng file thường trong archive với
file gốc. Không chứa file ignored như .env và node_modules. Không reset/clean/stash/xóa code cũ.
CodeCash chỉ đọc; không fetch hay chạy lệnh ghi dữ liệu trong repo tham chiếu này.

| Repo/worktree ban đầu | Nhánh/trạng thái đầu | Số file untracked đã sao lưu |
| --- | --- | --- |
| `btl-backend` | `chore/sync-base` | 0 |
| `btl-backend-audit` | `main...origin/main` | 0 |
| `btl-backend-contract` | `main...origin/main` | 0 |
| `btl-backend-decision` | `feat/decision-phase2-independent` | 78 |
| `btl-backend-execution` | `main...origin/main` | 0 |
| `btl-backend-identity` | `main...origin/main` | 0 |
| `btl-backend-payment` | `fix/payment-input-hardening` | 0 |
| `btl-backend-signing` | `main...origin/main` | 0 |
| `btl-frontend` | `feat/payment-approval...origin/feat/payment-approval [behind 20]` | 0 |
| `codecash` | `main...origin/main` | 0 |
| `worktrees/btl-backend-decision-core` | `feat/decision-independent-core...origin/main` | 8 |
| `worktrees/btl-frontend-decision-trace` | `feat/decision-trace` | 30 |

Fetch 9 repo BTL. Các repo đang ở main và sạch được fast-forward; main local của repo sạch đang
ở nhánh khác được cập nhật bằng fast-forward ref, giữ nguyên nhánh đang mở. Decision dirty giữ
nguyên main/HEAD và file local; kiểm tra main mới bằng worktree riêng. Hai worktree cũ không pull,
không đổi nhánh. Không merge nhánh Decision cũ vào bản mới.

| Repo | origin/main đã fetch |
| --- | --- |
| `btl-backend` | `06e8d467b1c88cdf9726b64b3b46822aa8b36409` |
| `btl-backend-identity` | `1022412941466c8dca12452e525207a10ea48593` |
| `btl-backend-contract` | `2d72399385205b3735e28a5b9c532b2dec6edda4` |
| `btl-backend-signing` | `a271b7edc74ddd2b045f881cb93745ebd51b04e9` |
| `btl-backend-execution` | `afe30013dbe5d1411308c3bce61a6b959e6c255c` |
| `btl-backend-decision` | `f4b41886a107bdcf00cda3fcb239cb2367c19480` |
| `btl-backend-payment` | `25e66ba09435792c739f0960cfb75c0aa67169f7` |
| `btl-backend-audit` | `98aae828f0a6146c45a5bb5c6a7aff5a43d936e1` |
| `btl-frontend` | `43342e61de2de1ebbb2aebf8dd9b3d03f3ea9fe9` |

Worktree mới:

- `worktrees/tv5-payment-integration`: `feat/tv5-payment-integration` từ Payment origin/main.
- `worktrees/tv5-milestone-id-verified`: `feat/tv5-milestone-id-verified` từ frontend origin/main; không sửa UI/cờ.
- `worktrees/tv5-decision-review`: `review/tv5-decision-main` từ Decision origin/main; chỉ đọc và chạy test.

## Hợp đồng Decision được xác nhận

Đọc OpenAPI, routers/evaluations.py, domain/evaluation.py, persistence.py, storage.py và test liên quan.

| Nội dung | JSON path/ý nghĩa |
| --- | --- |
| POST /evaluations | Quyền engine:evaluate; Payment không gọi endpoint này |
| GET /decisions/{milestoneId} | Quyền engine:read; data là toàn bộ Evaluation mới nhất của tổ chức trong token |
| GET /decisions/{milestoneId}/trace | data là trace trực tiếp, không phải Evaluation |
| Kết quả đã lưu | data.persisted=true, dryRun=false, evaluationId (UUID) |
| Dry run | persisted=false, không có evaluationId; không dùng lập lệnh |
| Quyết định | data.decision và data.paysOut |
| Tiền | data.amounts.plannedVnd, payableVnd, penaltyVnd: chuỗi đồng nguyên |
| Hash | data.reproducibility.decisionSha256; factsSha256 cũng thuộc reproducibility |
| Bộ luật | data.reproducibility.ruleSet: id, version, sha256 |
| Vết | data.trace; số chính xác trước làm tròn tại trace.penalty.exact |
| Confidence | data.confidence.score/factors; không quyết định số chi |
| rawPenaltyVnd | Đã bỏ, adapter không dùng |

POST không dryRun được lưu nguyên tử; replay cùng dữ kiện trả cùng evaluationId và không phát thêm
sự kiện. CONDITION_INVALID trả HOLD. decision.made có các trường nhóm trưởng công bố;
recipientIds hiện là mảng rỗng trong persistence.py. Không tự sinh danh sách người nhận.

401 token thiếu/sai, 403 thiếu quyền, 404 DECISION_NOT_FOUND hoặc không thấy kết quả tổ chức khác.
GET Decision không có nhánh nghiệp vụ 409 riêng; adapter giữ 409 nếu upstream trả. 409 thường gặp
ở Rule Set (trùng phiên bản, bất biến, không an toàn). Lỗi storage 503; ServiceClient ánh xạ 5xx
thành 502/503/504. Các quyền còn chịu snapshot runtime từ Identity.

Decision có engine:read cho CONTRACT_OWNER, FINANCE_APPROVER, SECONDARY_APPROVER,
LEGAL_REVIEWER và ADMIN_AUDITOR theo tổ chức. Payment vẫn dùng payments:transfer và phạm vi org;
không tự cấp quyền đọc mới cho members hoặc AUDITOR.

## Adapter Payment và tính an toàn

`service/src/payment-orders/decision-reader.ts` sử dụng ServiceClient từ chassis, DECISION_URL,
timeout 3000 ms, retries=0, chuyển tiếp Bearer token và request ID từ auditContext.
Chỉ GET kết quả có sẵn, validate persisted/dryRun, UUID evaluation, milestone/contract, tiền,
paysOut và định dạng SHA-256. Kiểm bất biến amounts bằng BigInt, không tính/làm tròn tiền thay Decision.
Hash chỉ kiểm định dạng, chưa tái tính checksum. ID evaluation kỳ vọng phải do Execution xác nhận
trong reservation; đây là đầu vào nội bộ adapter, chưa giả định endpoint/field Execution có sẵn.

HOLD/REJECT: 409 DECISION_NOT_PAYABLE. Evaluation mới khác bản đã ghim: 409 DECISION_CHANGED.
Dữ liệu upstream sai: 502 UPSTREAM_ERROR. Không thêm endpoint công khai hoặc nối runtime khi thiếu
reservation/compensation. Mặc định UnavailablePayableMilestoneSource giữ nguyên.

Idempotency đã rà: scope gồm tổ chức, người gọi, method và route; body khác cùng key trả 422;
replay chỉ trả nếu còn quyền đọc; giao dịch kiểm trùng và database unique index bảo vệ mỗi mốc.
Lệnh/audit/outbox được ghi cùng transaction. Crash giữa request có thể giữ key IN_PROGRESS 24 giờ:
đây là giới hạn đã có, không sửa chassis; đọc theo milestone rồi đối soát. Test hiện dùng nguồn giả,
không chứng minh reservation/rollback của Execution.

## Phối hợp TV4 và phần chưa thể triển khai

Yêu cầu đầy đủ ở `service/integration/TV4_REQUEST.md`. **Đã soạn, chưa gửi**; người dùng gửi cho TV4.

Main Execution có GET /milestones/{id}/payment-eligibility trả milestoneId, contractId, status,
eligible. Chưa có API khóa, reservation, chuyển PAYMENT_REQUESTED, xác nhận/bù trừ, ghim
current evaluationId hoặc cơ chế xử lý timeout của các bước đó. GET /executions/summary chưa có.
ID nhập mới là contractId:sequence; demo dùng MS041x. Chưa có bằng chứng mapping xuyên Execution,
Decision và Payment. Không bật MILESTONE_ID_VERIFIED (vẫn false).

Cần chốt thêm: ai được lập lệnh khi finance không nằm trong members; vai trò ADMIN_AUDITOR;
quy tắc số chi 0; tổ chức token dùng chấm để bên mua đọc lại được cùng evaluation. Không tự đoán.

## Kiểm thử và giới hạn

- Payment: typecheck, lint, format:check và build đã chạy; pnpm test đạt: Payment 137 pass/3 skip, chassis và scripts 79 pass/4 skip; smoke đạt.
  Adapter mới có 32 test HTTP, toàn bộ đạt. Bỏ qua PostgreSQL/RabbitMQ do thiếu biến môi trường.
- Frontend main 43342e6: pnpm check đạt; 77 file/480 test, coverage statements 87.44%, branches
  80.3%, functions 92.8%, lines 88.63%; build đạt. Không sửa frontend.
- Decision main f4b4188: pytest -q đạt 211, bỏ qua 35 ca do không cấu hình TEST_DATABASE_URL
  hoặc DATAPACK_DIR; có deprecation warnings trong môi trường Python 3.14. Không sửa engine.
- OpenAPI Payment/Decision: parse YAML, kiểm toàn bộ local $ref (24/69) và check_schema
  JSON Schema 2020-12 đạt; không nhận đây là kiểm chứng toàn bộ runtime qua gateway.
- Test ban đầu trong sandbox bị chặn listen EPERM, đã chạy lại Payment ngoài sandbox.
- Chưa chạy gateway E2E tạo/đọc lệnh, lock/rollback, lỗi Execution và timeout nhiều bước.
  Các ca này đang bị chặn bởi hợp đồng Execution, không ghi PASS.
- Chưa kiểm chứng PostgreSQL/RabbitMQ của thay đổi này tại local; test tương ứng skip khi thiếu env.

## File thay đổi và bàn giao

- service/src/payment-orders/decision-reader.ts
- service/test/decision-reader.test.mjs
- service/SERVICE.md
- service/CHANGELOG.md (không sửa CHANGELOG.md gốc)
- service/openapi.yaml (mô tả đúng trạng thái, không đổi endpoint)
- service/integration/TV4_REQUEST.md
- docs/bao-cao/TV5.md (báo cáo cá nhân theo yêu cầu)

CI/commit/PR được cập nhật ở bản bàn giao ngoài repo sau khi push. Chưa merge PR.

## Việc còn lại trước 05/12

TV4 xác nhận hợp đồng và mapping → cập nhật main trước chức năng mới → nối adapter Execution,
reservation và bù trừ → xác minh evaluationId/current decision → kiểm qua gateway với dữ liệu thật
→ đủ bằng chứng mới bật flag → test 403/409/503, timeout, chống trùng và rollback → hoàn thiện PR.
