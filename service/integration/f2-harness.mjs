import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { ServiceClient } from "@sc/nest-common";
import prettier from "prettier";
import bankClientModule from "../dist/bank-simulator/bank-client.js";

const { BankClient, BANK_CLIENT_DEFAULTS } = bankClientModule;
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const entry = join(repoRoot, "service", "dist", "bank-simulator", "main.js");
const resultDirectory = join(repoRoot, "service", "integration", "f2-results");
const SEED = "tv5-f2-seed-2026-12-04";
const SAMPLE_SIZE = 100;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startSimulator({ delayMs, failureRate, seed }) {
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    cwd: repoRoot,
    env: {
      ...process.env,
      BANK_SIMULATOR_PORT: String(port),
      BANK_SIMULATOR_DELAY_MS: String(delayMs),
      BANK_SIMULATOR_FAILURE_RATE: String(failureRate),
      BANK_SIMULATOR_SEED: seed,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childLog = "";
  child.stdout.on("data", (chunk) => (childLog += chunk));
  child.stderr.on("data", (chunk) => (childLog += chunk));
  const baseUrl = "http://127.0.0.1:" + port;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null)
      throw new Error("bank simulator exited during startup: " + childLog);
    try {
      const response = await fetch(baseUrl + "/health");
      if (response.ok) return { baseUrl, child, childLog: () => childLog };
    } catch {}
    await delay(25);
  }
  child.kill("SIGTERM");
  throw new Error("bank simulator did not become healthy: " + childLog);
}

async function stopSimulator(simulator) {
  if (!simulator || simulator.child.exitCode !== null) return;
  simulator.child.kill("SIGTERM");
  await once(simulator.child, "exit");
}

async function simulatorMetrics(baseUrl) {
  const response = await fetch(baseUrl + "/api/v1/__f2/metrics");
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

async function waitForTerminal(client, key, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = await client.byIdempotencyKey(key);
  while (last.status === "PROCESSING" && Date.now() < deadline) {
    await delay(250);
    last = await client.byIdempotencyKey(key);
  }
  assert.notEqual(
    last.status,
    "PROCESSING",
    "transfer " + key + " remained pending",
  );
  return last;
}

async function requestBankDirect(baseUrl, key, orderId) {
  const response = await fetch(baseUrl + "/api/v1/transfers", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: JSON.stringify({ orderId, amountVnd: "100000" }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

async function runFailureSample() {
  const simulator = await startSimulator({
    delayMs: 0,
    failureRate: 0.3,
    seed: SEED,
  });
  try {
    const outcomes = [];
    for (let i = 0; i < SAMPLE_SIZE; i++) {
      const transfer = await requestBankDirect(
        simulator.baseUrl,
        "f2-failure-" + i,
        "f2-order-" + i,
      );
      outcomes.push(transfer.status);
    }
    const metrics = await simulatorMetrics(simulator.baseUrl);
    const bankSuccesses = outcomes.filter(
      (status) => status === "SETTLED",
    ).length;
    const bankFailures = outcomes.filter(
      (status) => status === "FAILED",
    ).length;
    assert.equal(
      bankFailures,
      30,
      "seeded 100-transfer sample must reproduce 30 failures",
    );
    return {
      sampleSize: SAMPLE_SIZE,
      seed: SEED,
      configuredBankFailureRate: 0.3,
      bankSuccesses,
      bankFailures,
      bankSuccessRate: bankSuccesses / outcomes.length,
      bankFailureRate: bankFailures / outcomes.length,
      uniqueTransfers: metrics.uniqueTransfers,
      transferAttempts: metrics.transferAttempts,
      outcomes,
    };
  } finally {
    await stopSimulator(simulator);
  }
}

async function runCircuitScenario() {
  let failInfrastructure = true;
  let serverAttempts = 0;
  const server = createServer((_request, response) => {
    serverAttempts++;
    if (failInfrastructure) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "BANK_UNAVAILABLE" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        success: true,
        data: {
          transferId: "circuit-probe",
          orderId: "circuit-probe",
          amountVnd: "1",
          status: "PROCESSING",
          createdAt: new Date().toISOString(),
          completedAt: null,
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const client = new BankClient(
    new ServiceClient("bank-f2-circuit", baseUrl, BANK_CLIENT_DEFAULTS),
  );
  let clientErrorCount = 0;
  try {
    assert.equal(client.circuitState, "closed");
    for (let i = 0; i < BANK_CLIENT_DEFAULTS.breaker.failures; i++) {
      try {
        await client.byIdempotencyKey("circuit-probe");
      } catch {
        clientErrorCount++;
      }
    }
    assert.equal(client.circuitState, "open");
    const openedAt = Date.now();
    const attemptsBeforeRejectedCall = serverAttempts;
    let circuitBreakerRejected = 0;
    try {
      await client.byIdempotencyKey("circuit-probe");
    } catch (error) {
      if (error.message.includes("UPSTREAM_CIRCUIT_OPEN")) {
        circuitBreakerRejected++;
        clientErrorCount++;
      } else {
        throw error;
      }
    }
    assert.equal(serverAttempts, attemptsBeforeRejectedCall);
    while (client.circuitState === "open") await delay(25);
    assert.equal(client.circuitState, "half-open");
    const openDurationMs = Date.now() - openedAt;
    failInfrastructure = false;
    await client.byIdempotencyKey("circuit-probe");
    assert.equal(client.circuitState, "closed");
    return {
      transitions: ["closed", "open", "half-open", "closed"],
      configuredOpenMs: BANK_CLIENT_DEFAULTS.breaker.openMs,
      observedOpenDurationMs: openDurationMs,
      failureThreshold: BANK_CLIENT_DEFAULTS.breaker.failures,
      infrastructureFailures: clientErrorCount - circuitBreakerRejected,
      logicalCalls: BANK_CLIENT_DEFAULTS.breaker.failures + 2,
      faultServerAttempts: serverAttempts,
      circuitBreakerRejected,
      circuitBreakerRejectionRate:
        circuitBreakerRejected / (BANK_CLIENT_DEFAULTS.breaker.failures + 2),
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function rate(numerator, denominator) {
  return denominator === 0 ? 0 : numerator / denominator;
}

async function run() {
  const base = await startSimulator({
    delayMs: 5000,
    failureRate: 0.3,
    seed: SEED,
  });
  let clientErrors = 0;
  let clientLogicalCalls = 0;
  let pendingSimulated = 0;
  let reconciledSimulated = 0;
  let clientTimeouts = 0;
  let bulkheadRejections = 0;
  let mainMetrics;
  let slowScenario;
  let duplicateScenario;
  let bulkheadScenario;
  let failureScenario;
  let circuitScenario;
  const client = new BankClient(
    new ServiceClient("bank-simulator", base.baseUrl, BANK_CLIENT_DEFAULTS),
  );
  try {
    const slowBefore = await simulatorMetrics(base.baseUrl);
    const slowStarted = performance.now();
    clientLogicalCalls++;
    const slowReply = await client.transfer({
      idempotencyKey: "f2-slow-bank-key",
      orderId: "f2-slow-order",
      amountVnd: "100000",
    });
    const slowElapsedMs = Math.round(performance.now() - slowStarted);
    assert.equal(slowReply.status, "PENDING");
    pendingSimulated++;
    const disconnectDeadline = Date.now() + 1000;
    let afterDisconnect = await simulatorMetrics(base.baseUrl);
    while (
      afterDisconnect.clientDisconnects === slowBefore.clientDisconnects &&
      Date.now() < disconnectDeadline
    ) {
      await delay(25);
      afterDisconnect = await simulatorMetrics(base.baseUrl);
    }
    clientTimeouts +=
      afterDisconnect.clientDisconnects - slowBefore.clientDisconnects;
    assert.equal(clientTimeouts, 1);
    const slowFinal = await waitForTerminal(client, "f2-slow-bank-key");
    reconciledSimulated++;
    const slowAfter = await simulatorMetrics(base.baseUrl);
    assert.equal(slowAfter.uniqueTransfers - slowBefore.uniqueTransfers, 1);
    assert.equal(slowAfter.duplicateAttempts - slowBefore.duplicateAttempts, 1);
    assert.equal(
      slowAfter.duplicateSettlements - slowBefore.duplicateSettlements,
      0,
    );
    slowScenario = {
      delayMs: 5000,
      clientTimeoutMs: 3000,
      retries: 2,
      firstClientCallElapsedMs: slowElapsedMs,
      returnedStatus: slowReply.status,
      timeoutDetectedBySimulator: clientTimeouts,
      finalStatus: slowFinal.status,
      transferId: slowFinal.transferId,
      reconciledAfterTimeout: true,
    };

    failureScenario = await runFailureSample();

    const duplicateBefore = await simulatorMetrics(base.baseUrl);
    const duplicateStarted = performance.now();
    clientLogicalCalls += 5;
    const duplicateReplies = await Promise.all(
      Array.from({ length: 5 }, () =>
        client.transfer({
          idempotencyKey: "f2-duplicate-key",
          orderId: "f2-duplicate-order",
          amountVnd: "250000",
        }),
      ),
    );
    pendingSimulated += duplicateReplies.filter(
      (reply) => reply.status === "PENDING",
    ).length;
    const duplicateFinal = await waitForTerminal(client, "f2-duplicate-key");
    reconciledSimulated++;
    const duplicateAfter = await simulatorMetrics(base.baseUrl);
    const duplicateTimeoutDelta =
      duplicateAfter.clientDisconnects - duplicateBefore.clientDisconnects;
    clientTimeouts += duplicateTimeoutDelta;
    duplicateScenario = {
      logicalRequests: duplicateReplies.length,
      requestElapsedMs: Math.round(performance.now() - duplicateStarted),
      returnedPending: duplicateReplies.filter(
        (reply) => reply.status === "PENDING",
      ).length,
      uniqueTransferDelta:
        duplicateAfter.uniqueTransfers - duplicateBefore.uniqueTransfers,
      duplicateAttemptDelta:
        duplicateAfter.duplicateAttempts - duplicateBefore.duplicateAttempts,
      duplicateSettlementDelta:
        duplicateAfter.duplicateSettlements -
        duplicateBefore.duplicateSettlements,
      clientTimeoutDelta: duplicateTimeoutDelta,
      finalStatus: duplicateFinal.status,
      reconciled: true,
    };
    assert.equal(duplicateScenario.uniqueTransferDelta, 1);
    assert.equal(duplicateScenario.duplicateAttemptDelta, 5);
    assert.equal(duplicateScenario.duplicateSettlementDelta, 0);

    const bulkheadBefore = await simulatorMetrics(base.baseUrl);
    clientLogicalCalls += 10;
    const bulkheadResults = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) =>
        client.transfer({
          idempotencyKey: "f2-bulkhead-" + index,
          orderId: "f2-bulkhead-order-" + index,
          amountVnd: "50000",
        }),
      ),
    );
    const accepted = [];
    for (let i = 0; i < bulkheadResults.length; i++) {
      const result = bulkheadResults[i];
      if (result.status === "fulfilled") {
        accepted.push("f2-bulkhead-" + i);
        if (result.value.status === "PENDING") pendingSimulated++;
      } else if (result.reason.message.includes("UPSTREAM_BUSY")) {
        bulkheadRejections++;
      } else {
        clientErrors++;
      }
    }
    assert.equal(accepted.length, 5);
    assert.equal(bulkheadRejections, 5);
    for (const key of accepted) {
      await waitForTerminal(client, key);
      reconciledSimulated++;
    }
    const bulkheadAfter = await simulatorMetrics(base.baseUrl);
    bulkheadScenario = {
      logicalRequests: 10,
      admittedByBulkhead: accepted.length,
      rejectedByBulkhead: bulkheadRejections,
      uniqueTransferDelta:
        bulkheadAfter.uniqueTransfers - bulkheadBefore.uniqueTransfers,
      clientTimeoutDelta:
        bulkheadAfter.clientDisconnects - bulkheadBefore.clientDisconnects,
      noRejectedRequestReachedBank:
        bulkheadAfter.transferAttempts - bulkheadBefore.transferAttempts === 10,
    };
    assert.equal(bulkheadScenario.noRejectedRequestReachedBank, true);
    clientTimeouts += bulkheadScenario.clientTimeoutDelta;

    mainMetrics = await simulatorMetrics(base.baseUrl);
  } finally {
    await stopSimulator(base);
  }

  circuitScenario = await runCircuitScenario();
  clientLogicalCalls += circuitScenario.logicalCalls;
  clientErrors += circuitScenario.infrastructureFailures;

  const uniqueTransfers =
    mainMetrics.uniqueTransfers + failureScenario.uniqueTransfers;
  const bankSuccesses =
    mainMetrics.bankSuccesses + failureScenario.bankSuccesses;
  const bankFailures = mainMetrics.bankFailures + failureScenario.bankFailures;
  const simulatorRequests =
    mainMetrics.totalRequests + failureScenario.transferAttempts;
  const duplicateAttempts = mainMetrics.duplicateAttempts;
  const duplicateSettlements = mainMetrics.duplicateSettlements;
  const allCompleted = bankSuccesses + bankFailures;
  const metrics = {
    totalRequests: simulatorRequests,
    uniqueTransfers,
    duplicateAttempts,
    duplicateSettlements,
    bankSuccesses,
    bankFailures,
    bankSuccessRate: rate(bankSuccesses, allCompleted),
    bankFailureRate: rate(bankFailures, allCompleted),
    failureRateSample: failureScenario,
    clientTimeoutCount: clientTimeouts,
    clientLogicalCalls,
    clientTimeoutRate: rate(clientTimeouts, clientLogicalCalls),
    clientErrorCount: clientErrors,
    clientErrorRate: rate(clientErrors, clientLogicalCalls),
    circuitBreakerOpenDurationMs: circuitScenario.observedOpenDurationMs,
    circuitBreakerConfiguredOpenMs: circuitScenario.configuredOpenMs,
    circuitBreakerRejected: circuitScenario.circuitBreakerRejected,
    circuitBreakerRejectionRate: circuitScenario.circuitBreakerRejectionRate,
    bulkheadRejected: bulkheadRejections,
    pendingSimulated,
    reconciledSimulated,
    simulatorPendingAtEnd: mainMetrics.pendingTransfers,
  };
  const report = {
    generatedAt: new Date().toISOString(),
    seed: SEED,
    configuration: {
      simulatorDelayMs: 5000,
      simulatorFailureRate: 0.3,
      sampleSize: SAMPLE_SIZE,
      bankClient: BANK_CLIENT_DEFAULTS,
    },
    scenarios: {
      slowBank: slowScenario,
      failureRate: {
        sampleSize: failureScenario.sampleSize,
        configuredRate: failureScenario.configuredBankFailureRate,
        successes: failureScenario.bankSuccesses,
        failures: failureScenario.bankFailures,
        successRate: failureScenario.bankSuccessRate,
        failureRate: failureScenario.bankFailureRate,
      },
      circuitBreaker: circuitScenario,
      duplicate: duplicateScenario,
      bulkhead: bulkheadScenario,
    },
    metrics,
    interpretation:
      "All pending/reconciled counts are bank simulator harness observations; they are not PaymentOrder states.",
    scope:
      "Local simulator and HTTP stand-ins only. No Payment order, Decision evaluation, or S4 operation was executed.",
  };
  const markdown = [
    "# TV5 F2 preparation metrics",
    "",
    "Generated: " + report.generatedAt,
    "Seed: " + SEED + "; failure-rate sample: " + SAMPLE_SIZE + " transfers.",
    "",
    "| Metric | Result |",
    "| --- | ---: |",
    "| Total simulator requests | " + metrics.totalRequests + " |",
    "| Unique transfers | " + metrics.uniqueTransfers + " |",
    "| Duplicate attempts | " + metrics.duplicateAttempts + " |",
    "| Duplicate settlements | " + metrics.duplicateSettlements + " |",
    "| Bank successes | " +
      metrics.bankSuccesses +
      " (" +
      (metrics.bankSuccessRate * 100).toFixed(1) +
      "%) |",
    "| Bank failures | " +
      metrics.bankFailures +
      " (" +
      (metrics.bankFailureRate * 100).toFixed(1) +
      "%) |",
    "| 30% sample failures | " +
      failureScenario.bankFailures +
      "/" +
      SAMPLE_SIZE +
      " (" +
      (failureScenario.bankFailureRate * 100).toFixed(1) +
      "%) |",
    "| Client timeouts | " +
      metrics.clientTimeoutCount +
      " (" +
      (metrics.clientTimeoutRate * 100).toFixed(1) +
      "% of ServiceClient calls) |",
    "| Client errors | " +
      metrics.clientErrorCount +
      " (" +
      (metrics.clientErrorRate * 100).toFixed(1) +
      "% of ServiceClient calls) |",
    "| Circuit breaker open duration | " +
      metrics.circuitBreakerOpenDurationMs +
      " ms (configured " +
      metrics.circuitBreakerConfiguredOpenMs +
      " ms) |",
    "| Circuit breaker rejected | " + metrics.circuitBreakerRejected + " |",
    "| Bulkhead rejected | " + metrics.bulkheadRejected + " |",
    "| Pending simulated responses | " + metrics.pendingSimulated + " |",
    "| Reconciled simulated transfers | " + metrics.reconciledSimulated + " |",
    "| Still processing at end | " + metrics.simulatorPendingAtEnd + " |",
    "",
    "## Scenario evidence",
    "",
    "- Slow bank: " +
      slowScenario.timeoutDetectedBySimulator +
      " client disconnect/timeout(s); retry returned " +
      slowScenario.returnedStatus +
      "; final bank status " +
      slowScenario.finalStatus +
      "; no duplicate transfer key was created.",
    "- Failure rate: " +
      failureScenario.bankFailures +
      " of " +
      SAMPLE_SIZE +
      " unique transfers failed with seed " +
      SEED +
      ". Re-running uses the same ordered outcomes.",
    "- Circuit breaker: " +
      circuitScenario.transitions.join(" → ") +
      "; one request was rejected while OPEN without reaching the fault server.",
    "- Duplicate: " +
      duplicateScenario.logicalRequests +
      " concurrent same-key calls produced " +
      duplicateScenario.uniqueTransferDelta +
      " unique transfer and " +
      duplicateScenario.duplicateAttemptDelta +
      " duplicate attempts; " +
      duplicateScenario.duplicateSettlementDelta +
      " duplicate settlement(s).",
    "- Bulkhead: admitted " +
      bulkheadScenario.admittedByBulkhead +
      " calls and rejected " +
      bulkheadScenario.rejectedByBulkhead +
      " before they reached the simulator.",
    "",
    "## Scope and limits",
    "",
    "These metrics describe only this local simulator/harness. PENDING and reconciliation counts are not PaymentOrder states. This does not complete S4 or prove F2 end-to-end against a deployed bank or Payment runtime.",
    "",
  ].join("\n");

  await mkdir(resultDirectory, { recursive: true });
  await writeFile(
    join(resultDirectory, "metrics.json"),
    await prettier.format(JSON.stringify(report), { parser: "json" }),
  );
  await writeFile(
    join(resultDirectory, "metrics.md"),
    await prettier.format(markdown, { parser: "markdown" }),
  );
  process.stdout.write(
    JSON.stringify(
      { scenarios: report.scenarios, metrics: report.metrics },
      null,
      2,
    ) + "\n",
  );
}

run().catch((error) => {
  process.stderr.write(String(error.stack || error) + "\n");
  process.exitCode = 1;
});
