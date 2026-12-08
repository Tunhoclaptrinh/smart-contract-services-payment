# TV5 Phase 2.21 F2 Resilience Metrics

- Run ID: `f2-phase221-1796756988041`
- Commit: `7e8a0dba15553b1d2a5245914efbdbba8069a8f2`
- Generated: 2026-12-08T19:09:48.041Z
- Environment: v24.22.3, PostgreSQL 17.6 (isolated), RabbitMQ 3.13 (isolated), `BANK_PROVIDER=SIMULATOR`, `LIVE_PAYOUT_ENABLED=false`

| Experiment | Scenario                                | Sample | Success | Failed | Duplicate Settlements | Mean / Key Duration (ms) | Status |
| ---------- | --------------------------------------- | -----: | ------: | -----: | --------------------: | -----------------------: | ------ |
| F2.1       | Baseline (0ms, 0%)                      |    100 |     100 |      0 |                     0 |                    321.7 | PASS   |
| F2.2       | Bank Failure 30% (3 runs)               |    300 |     216 |     84 |                     0 |                   322.48 | PASS   |
| F2.3a      | Slow Bank (5000ms, 0%)                  |     10 |      10 |      0 |                     0 |                   3381.6 | PASS   |
| F2.3b      | Mandatory Combined (5000ms, 30%)        |     20 |      15 |      5 |                     0 |                  3701.26 | PASS   |
| F2.4       | Retry & Lookup-Before-Retry             |      2 |       2 |      0 |                     0 |                    62.19 | PASS   |
| F2.5       | Circuit Breaker (5 err, 10s open)       |      9 |       1 |      5 |                     0 |                 10024.06 | PASS   |
| F2.6       | Bulkhead (maxConcurrent=5)              |     86 |      21 |     65 |                     0 |                    36.01 | PASS   |
| F2.7       | Idempotency (5/10/50 + conflict)        |     68 |       3 |      0 |                     0 |                        0 | PASS   |
| F2.8       | Crash Recovery (PG Simulator + Payment) |      1 |       1 |      0 |                     0 |                   520.02 | PASS   |
| F2.9       | RabbitMQ Outage & Outbox Recovery       |      1 |       1 |      0 |                     0 |                        0 | PASS   |

## Error & Rejection Classification

- Bank business failures (FAILED): F2.1=0, F2.2=84/300, F2.3b=5/20, F2.5 business probe=6
- Transport failures (503): F2.4=2, F2.5=5 logical (15 upstream attempts)
- Client timeouts (504): F2.3a=10, F2.3b=20, F2.8=1
- Circuit breaker rejections (UPSTREAM_CIRCUIT_OPEN): F2.5=3 (upstreamRequestsWhileOpen=0, halfOpenProbeRequests=1)
- Bulkhead rejections (UPSTREAM_BUSY): F2.6=65
