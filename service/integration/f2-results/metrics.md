# TV5 F2 preparation metrics

Generated: 2026-12-04T04:24:59.133Z
Seed: tv5-f2-seed-2026-12-04; failure-rate sample: 100 transfers.

| Metric                         |                           Result |
| ------------------------------ | -------------------------------: |
| Total simulator requests       |                              149 |
| Unique transfers               |                              107 |
| Duplicate attempts             |                               11 |
| Duplicate settlements          |                                0 |
| Bank successes                 |                       76 (71.0%) |
| Bank failures                  |                       31 (29.0%) |
| 30% sample failures            |                   30/100 (30.0%) |
| Client timeouts                | 7 (30.4% of ServiceClient calls) |
| Client errors                  | 5 (21.7% of ServiceClient calls) |
| Circuit breaker open duration  |   10009 ms (configured 10000 ms) |
| Circuit breaker rejected       |                                1 |
| Bulkhead rejected              |                                5 |
| Pending simulated responses    |                               11 |
| Reconciled simulated transfers |                                7 |
| Still processing at end        |                                0 |

## Scenario evidence

- Slow bank: 1 client disconnect/timeout(s); retry returned PENDING; final bank status SETTLED; no duplicate transfer key was created.
- Failure rate: 30 of 100 unique transfers failed with seed tv5-f2-seed-2026-12-04. Re-running uses the same ordered outcomes.
- Circuit breaker: closed → open → half-open → closed; one request was rejected while OPEN without reaching the fault server.
- Duplicate: 5 concurrent same-key calls produced 1 unique transfer and 5 duplicate attempts; 0 duplicate settlement(s).
- Bulkhead: admitted 5 calls and rejected 5 before they reached the simulator.

## Scope and limits

These metrics describe only this local simulator/harness. PENDING and reconciliation counts are not PaymentOrder states. This does not complete S4 or prove F2 end-to-end against a deployed bank or Payment runtime.
