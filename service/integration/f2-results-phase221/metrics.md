# TV5 Phase 2.21 F2 Resilience Metrics

- Run ID: `f2-phase221-1796756333517`
- Commit: `9be0eae20df3a74a2615cf80fe3e78d107c06cbb`
- Generated: 2026-12-08T18:58:53.517Z
- Environment: v24.22.3, PostgreSQL 17.6 (isolated), RabbitMQ 3.13 (isolated), `BANK_PROVIDER=SIMULATOR`, `LIVE_PAYOUT_ENABLED=false`

| Experiment | Scenario                                | Sample | Success | Failed | Duplicate Settlements | Mean / Key Duration (ms) | Status |
| ---------- | --------------------------------------- | -----: | ------: | -----: | --------------------: | -----------------------: | ------ |
| F2.1       | Baseline (0ms, 0%)                      |    100 |     100 |      0 |                     0 |                   322.12 | PASS   |
| F2.2       | Bank Failure 30% (3 runs)               |    300 |     216 |     84 |                     0 |                   320.95 | PASS   |
| F2.3a      | Slow Bank (5000ms, 0%)                  |     10 |      10 |      0 |                     0 |                   3396.5 | PASS   |
| F2.3b      | Mandatory Combined (5000ms, 30%)        |     20 |      15 |      5 |                     0 |                   3747.3 | PASS   |
| F2.4       | Retry & Lookup-Before-Retry             |      2 |       2 |      0 |                     0 |                    67.06 | PASS   |
| F2.5       | Circuit Breaker (5 err, 10s open)       |      9 |       1 |     15 |                     0 |                 10017.15 | PASS   |
| F2.6       | Bulkhead (maxConcurrent=5)              |     86 |      21 |     65 |                     0 |                    36.01 | PASS   |
| F2.7       | Idempotency (5/10/50 + conflict)        |     68 |       3 |      0 |                     0 |                        0 | PASS   |
| F2.8       | Crash Recovery (PG Simulator + Payment) |      1 |       1 |      0 |                     0 |                   483.21 | PASS   |
| F2.9       | RabbitMQ Outage & Outbox Recovery       |      1 |       1 |      0 |                     0 |                        0 | PASS   |
