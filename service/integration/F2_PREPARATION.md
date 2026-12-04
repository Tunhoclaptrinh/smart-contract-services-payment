# TV5 F2 preparation — Bank Simulator

## Phạm vi

Bank Simulator là tiến trình độc lập trong repository Payment. Nó bind 127.0.0.1, không phải
Payment API, không được nối vào PaymentOrdersService, và không có route trong gateway. Trạng thái
transfer chỉ ở memory và mất khi tiến trình dừng. Không có PaymentOrder, reservation, settlement
event hoặc bank callback nào được tạo.

## Chạy lại

Yêu cầu Node 24:

    nvm use 24
    pnpm build
    node service/integration/f2-harness.mjs

Harness tự chạy simulator với port loopback tạm và ghi f2-results/metrics.json cùng
f2-results/metrics.md. Để chạy simulator riêng với mặc định F2:

    BANK_SIMULATOR_PORT=3999 \
    BANK_SIMULATOR_DELAY_MS=5000 \
    BANK_SIMULATOR_FAILURE_RATE=0.30 \
    BANK_SIMULATOR_SEED=tv5-f2-seed-2026-12-04 \
      node service/dist/bank-simulator/main.js

## Kết quả lần chạy 2026-12-04

| Kịch bản / metric | Kết quả |
| --- | ---: |
| Slow bank: delay / timeout / retry | 5000 ms / 3000 ms / 2 retries |
| Slow bank: thời gian client call đầu | 3134 ms |
| Slow bank: server thấy disconnect trong lúc xử lý | 1 |
| Slow bank: retry trả về; trạng thái cuối | PENDING; SETTLED |
| Failure-rate sample | 100 unique transfers, seed tv5-f2-seed-2026-12-04 |
| Failure-rate sample: ngân hàng thành công / thất bại | 70 / 30 (70% / 30%) |
| Circuit breaker transitions | CLOSED → OPEN → HALF_OPEN → CLOSED |
| Circuit breaker mở (cấu hình / đo được) | 10000 ms / 10009 ms |
| Circuit breaker bị từ chối khi OPEN | 1; request không tới fault stand-in |
| 5 duplicate calls cùng key | 1 transfer duy nhất, 5 duplicate attempts, 0 duplicate settlements |
| Bulkhead với 10 lệnh song song | 5 được nhận; 5 bị từ chối trước simulator |
| Tổng simulator requests / unique transfers | 149 / 107 |
| Duplicate attempts / settlements | 11 / 0 |
| Bank outcomes tổng | 76 settled, 31 failed; failure rate 29.0% |
| Client timeouts / ServiceClient logical calls | 7 / 23 (30.4%) |
| Client upstream errors / ServiceClient logical calls | 5 / 23 (21.7%) |
| Circuit breaker rejection rate | 1 / 7 breaker calls (14.3%) |
| Pending simulated responses / reconciled transfers | 11 / 7 |
| Transfers còn PROCESSING khi kết thúc | 0 |

## Cách đọc metrics

- Bank failure rate tính trên transfer duy nhất đã hoàn tất. Sample 100 giao dịch chạy qua simulator
  delay 0 ms để đo outcome ngân hàng tách khỏi timeout/retry của client. Outcome sequence lặp lại
  theo seed; UUID và thời điểm phát sinh không cố định.
- totalRequests đếm POST transfer và GET đối soát qua các simulator process; bỏ qua health/metrics
  probes, fault stand-in của breaker và lệnh bị bulkhead từ chối trước khi gửi.
- clientTimeoutCount lấy từ kết nối bị client đóng trong lúc simulator còn PROCESSING; ở harness
  này client có timeout 3000 ms nên các disconnect đó tương ứng các timeout đã tiêm. Client retry
  vẫn giữ nguyên Idempotency-Key.
- clientErrorCount chỉ đếm lỗi upstream trả về caller. Circuit breaker rejection, bulkhead
  rejection và client timeout được báo riêng, không gộp với bank failure rate.
- Pending/reconciled chỉ là trạng thái trong simulator/harness, không phải trạng thái
  PaymentOrder.PENDING.

## Đã chứng minh và còn phụ thuộc

Đã kiểm tra bằng unit/HTTP stand-in và tiến trình loopback: idempotency cùng key, conflict khi payload
khác, đồng thời cùng key, tiếp tục xử lý sau client timeout, đối soát trạng thái cuối, outcome 30%
có seed, built-in ServiceClient breaker/bulkhead, và không nhân đôi transfer.

Chưa chạy xuyên Payment/Execution/Decision hoặc với ngân hàng triển khai thật. Harness không hoàn
thành S4/F2 E2E. TV4 vẫn cần cung cấp reservation/compensation và evaluation pinning; TV1 cần cấp
service identity nếu các service kết nối qua môi trường triển khai. Không nối BankClient vào luồng
tạo lệnh.
