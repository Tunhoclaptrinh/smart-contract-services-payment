import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { BaseService, ServiceClient, auditContext } from "@sc/nest-common";
import { sealDecision } from "./decision-fixture.mjs";
import executionModule from "../dist/payment-orders/execution-reader.js";
import decisionModule from "../dist/payment-orders/decision-reader.js";
import membersModule from "../dist/payment-orders/execution-members-reader.js";
import sourceModule from "../dist/payment-orders/payable-milestone-source.js";
import ordersModule from "../dist/payment-orders/payment-orders.service.js";
import { actor, sandbox, storage, serve } from "./helpers.mjs";

const { ExecutionReader } = executionModule;
const { DecisionReader } = decisionModule;
const { ExecutionMembersReader } = membersModule;
const { ReadOnlyPayableMilestoneSource } = sourceModule;
const { PaymentOrdersService } = ordersModule;

function data(id = "MS0415") {
  const contractId = id === "APP-HTTP-1:1" ? "APP-HTTP-1" : "CT0104";
  const milestone = {
    id,
    contractId,
    sequence: 1,
    type: "DELIVERY",
    name: "Delivery",
    dueDate: "2026-12-03",
    plannedVnd: "101",
    status: "ELIGIBLE_FOR_PAYMENT",
    pending: [
      {
        key: "PAYMENT",
        kind: "PAYMENT",
        state: "BLOCKING",
        side: "BUYER",
        subject: null,
      },
    ],
  };
  return {
    milestone,
    detail: {
      contract: {
        id: contractId,
        buyer: { id: "org-buyer" },
        lifecycle: "ACTIVE",
      },
      milestones: [structuredClone(milestone)],
    },
    eligibility: {
      milestoneId: id,
      contractId,
      status: milestone.status,
      eligible: true,
    },
    members: {
      contractId,
      members: [
        {
          userId: "u-finance",
          side: "BUYER",
          duty: "APPROVER",
          milestones: [1],
        },
      ],
    },
    decision: {
      milestoneId: id,
      contractId,
      evaluationId: "41173012-b6dc-486d-b35b-bce069d440d7",
      decision: "RELEASE",
      paysOut: true,
      reasonCode: "PAYMENT_READY",
      ruleId: "release",
      milestoneStatus: "ELIGIBLE_FOR_PAYMENT",
      facts: { evidence: ["proof-1"] },
      persisted: true,
      dryRun: false,
      amounts: { plannedVnd: "101", payableVnd: "101", penaltyVnd: "0" },
      reproducibility: {
        decisionSha256: "a".repeat(64),
        factsSha256: "c".repeat(64),
        ruleSet: { id: "rs-1", version: "BTL-2026-v1", sha256: "b".repeat(64) },
      },
    },
  };
}

// Actual HTTP requests to contract stand-ins. These are not deployed-service E2E tests.
async function fixture(
  t,
  { id = "MS0415", change = () => {}, failure, delay = 0 } = {},
) {
  const body = data(id);
  sealDecision(body.decision);
  change(body);
  const calls = [];
  const snapshotRoutes = [
    `/api/v1/milestones/${encodeURIComponent(id)}`,
    `/api/v1/executions/${encodeURIComponent(data(id).milestone.contractId)}`,
    `/api/v1/milestones/${encodeURIComponent(id)}/payment-eligibility`,
    `/api/v1/executions/${encodeURIComponent(data(id).milestone.contractId)}/members`,
    `/api/v1/decisions/${encodeURIComponent(id)}`,
  ];
  const confirmRoutes = snapshotRoutes;
  const values = [
    body.milestone,
    body.detail,
    body.eligibility,
    body.members,
    body.decision,
  ];
  const server = createServer((req, res) => {
    const index = snapshotRoutes.indexOf(req.url);
    const requestIndex = calls.length;
    calls.push({ method: req.method, url: req.url, headers: req.headers });
    const fails = failure?.step === requestIndex;
    const timer = setTimeout(
      () => {
        res.writeHead(fails ? failure.status : index < 0 ? 404 : 200, {
          "content-type": "application/json",
        });
        res.end(
          JSON.stringify(
            fails
              ? { code: failure.code }
              : { success: true, data: values[index] },
          ),
        );
      },
      fails ? delay : 0,
    );
    res.on("close", () => clearTimeout(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = (name) =>
    new ServiceClient(name, base, { timeoutMs: delay ? 50 : 1000, retries: 0 });
  const reader = new ExecutionReader(client("execution"));
  const source = new ReadOnlyPayableMilestoneSource(
    reader,
    new DecisionReader(client("decision")),
    new ExecutionMembersReader(client("execution")),
  );
  const request = {
    milestoneId: id,
    actor: actor(),
    token: "buyer-finance-token",
  };
  return {
    body,
    calls,
    snapshotRoutes,
    confirmRoutes,
    reader,
    source,
    request,
    base,
  };
}

async function rejected(promise, status, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.getStatus(), status);
    assert.ok(JSON.stringify(error.getResponse()).includes(code));
    return true;
  });
}

for (const id of ["MS0415", "APP-HTTP-1:1", "MS0020"]) {
  test(`reads canonical ${id}, forwards context and stays blocked after Decision RELEASE`, async (t) => {
    const f = await fixture(t, { id });
    await rejected(
      auditContext.run(
        { requestId: "tv5-phase24", method: "GET", path: "/preflight" },
        () => f.source.confirm(f.request),
      ),
      503,
      "UPSTREAM_UNAVAILABLE",
    );
    assert.deepEqual(
      f.calls.map((c) => c.url),
      f.confirmRoutes,
    );
    for (const call of f.calls) {
      assert.equal(call.method, "GET");
      assert.equal(call.headers.authorization, "Bearer buyer-finance-token");
      assert.equal(call.headers["x-request-id"], "tv5-phase24");
      assert.equal(call.headers["idempotency-key"], undefined);
    }
    assert.equal(f.body.milestone.id, id);
    assert.equal(f.body.eligibility.milestoneId, id);
  });
}

test("composes member scope and persisted Decision without turning assignment into permission", async (t) => {
  const f = await fixture(t);
  const snapshot = await f.source.readSnapshot(f.request);
  assert.equal(snapshot.milestoneId, f.request.milestoneId);
  assert.equal(snapshot.contractId, f.body.milestone.contractId);
  assert.equal(snapshot.organizationId, "org-buyer");
  assert.equal(snapshot.sequence, 1);
  assert.deepEqual(snapshot.members, f.body.members.members);
  assert.equal(snapshot.actorAssignment, "ASSIGNED");
  assert.equal(snapshot.decision.evaluationId, f.body.decision.evaluationId);
  assert.deepEqual(
    f.calls.map((call) => call.url),
    f.snapshotRoutes,
  );
  assert.ok(f.calls.every((call) => call.method === "GET"));
  assert.ok(
    f.calls.every(
      (call) => call.headers.authorization === "Bearer buyer-finance-token",
    ),
  );
});

test("accepts equal milestone sequences from detail and contract before composing the snapshot", async (t) => {
  const f = await fixture(t);
  const snapshot = await f.source.readSnapshot(f.request);
  assert.equal(snapshot.sequence, f.body.milestone.sequence);
  assert.equal(snapshot.sequence, f.body.detail.milestones[0].sequence);
  assert.equal(snapshot.actorAssignment, "ASSIGNED");
  assert.equal(f.calls.length, 5);
});

test("rejects a sequence mismatch before reading Members or Decision", async (t) => {
  const f = await fixture(t, {
    change: (body) => {
      body.detail.milestones[0].sequence = 2;
    },
  });
  await rejected(
    f.source.readSnapshot(f.request),
    502,
    "MILESTONE_SEQUENCE_MISMATCH",
  );
  assert.deepEqual(
    f.calls.map((call) => call.url),
    f.snapshotRoutes.slice(0, 2),
  );
  assert.ok(f.calls.every((call) => call.method === "GET"));
});

for (const [name, change, expectedCalls] of [
  [
    "detail sequence missing",
    (body) => {
      delete body.milestone.sequence;
    },
    1,
  ],
  [
    "contract sequence missing",
    (body) => {
      delete body.detail.milestones[0].sequence;
    },
    2,
  ],
  [
    "detail sequence has wrong type",
    (body) => {
      body.milestone.sequence = "1";
    },
    1,
  ],
  [
    "contract sequence has wrong type",
    (body) => {
      body.detail.milestones[0].sequence = "1";
    },
    2,
  ],
]) {
  test(`rejects ${name} without guessing or reading Members/Decision`, async (t) => {
    const f = await fixture(t, { change });
    await rejected(f.source.readSnapshot(f.request), 502, "UPSTREAM_ERROR");
    assert.equal(f.calls.length, expectedCalls);
    assert.ok(f.calls.every((call) => call.method === "GET"));
    assert.ok(
      f.calls.every(
        (call) =>
          !call.url.includes("/members") && !call.url.includes("/decisions/"),
      ),
    );
  });
}

test("keeps the canonical imported milestone ID with a colon when sequences match", async (t) => {
  const f = await fixture(t, { id: "APP-HTTP-1:1" });
  const snapshot = await f.source.readSnapshot(f.request);
  assert.equal(snapshot.milestoneId, "APP-HTTP-1:1");
  assert.equal(snapshot.sequence, 1);
  assert.ok(
    f.calls.some((call) => call.url === "/api/v1/decisions/APP-HTTP-1%3A1"),
  );
  assert.ok(f.calls.every((call) => call.method === "GET"));
});

test("composed snapshot keeps null duty and unknown milestone scope without defaulting to allowed", async (t) => {
  const f = await fixture(t, {
    change: (body) => {
      body.members.members = [
        { userId: "u-finance", side: "BUYER", duty: null, milestones: null },
      ];
    },
  });
  const snapshot = await f.source.readSnapshot(f.request);
  assert.deepEqual(snapshot.members, [
    { userId: "u-finance", side: "BUYER", duty: null, milestones: null },
  ]);
  assert.equal(snapshot.actorAssignment, "SCOPE_UNKNOWN");
});

test("composed snapshot preserves multiple signed duties and does not assign an absent user", async (t) => {
  const f = await fixture(t, {
    change: (body) => {
      body.members.members = [
        {
          userId: "u-finance",
          side: "SUPPLIER",
          duty: "EXECUTOR",
          milestones: [1],
        },
        {
          userId: "u-finance",
          side: "BUYER",
          duty: "APPROVER",
          milestones: [2],
        },
      ];
    },
  });
  const snapshot = await f.source.readSnapshot({
    ...f.request,
    actor: actor("FINANCE_APPROVER", "org-buyer", "u-not-listed"),
  });
  assert.deepEqual(snapshot.members, f.body.members.members);
  assert.equal(snapshot.actorAssignment, "NOT_ASSIGNED");
});

test("preserves the canonical milestone sequence for a members-scope comparison", async (t) => {
  const f = await fixture(t);
  const { milestone } = await f.reader.read(
    f.request.milestoneId,
    f.request.actor,
    f.request.token,
  );
  assert.equal(milestone.id, "MS0415");
  assert.equal(milestone.sequence, 1);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call.method === "GET"));
});

test("PENALTY is read but cannot confirm S4", async (t) => {
  const f = await fixture(t, {
    change: (b) => {
      b.decision.decision = "PENALTY";
      b.decision.amounts.payableVnd = "91";
      b.decision.amounts.penaltyVnd = "10";
      sealDecision(b.decision);
    },
  });
  await rejected(f.source.confirm(f.request), 503, "UPSTREAM_UNAVAILABLE");
  assert.equal(f.calls.length, 5);
});

test("WAITING_APPROVAL is not eligible and does not call Decision", async (t) => {
  const f = await fixture(t, {
    change: (b) => {
      b.milestone.status =
        b.detail.milestones[0].status =
        b.eligibility.status =
          "WAITING_APPROVAL";
      b.eligibility.eligible = false;
    },
  });
  await rejected(f.source.confirm(f.request), 409, "MILESTONE_NOT_ELIGIBLE");
  assert.equal(f.calls.length, 3);
});

const invalid = {
  "milestone id": [
    0,
    (b) => {
      b.milestone.id = "wrong";
    },
  ],
  "missing contract": [
    0,
    (b) => {
      delete b.milestone.contractId;
    },
  ],
  "milestone status": [
    0,
    (b) => {
      b.milestone.status = "UNKNOWN";
    },
  ],
  "numeric money": [
    0,
    (b) => {
      b.milestone.plannedVnd = 101;
    },
  ],
  "fractional money": [
    0,
    (b) => {
      b.milestone.plannedVnd = "100.5";
    },
  ],
  "money above Number.MAX_SAFE_INTEGER and contract ceiling": [
    0,
    (b) => {
      b.milestone.plannedVnd = "9007199254740993";
    },
  ],
  "pending array": [
    0,
    (b) => {
      b.milestone.pending = null;
    },
  ],
  "pending state": [
    0,
    (b) => {
      b.milestone.pending[0].state = ["DONE"];
    },
  ],
  "pending kind": [
    0,
    (b) => {
      b.milestone.pending[0].kind = "UNKNOWN";
    },
  ],
  "pending subject": [
    0,
    (b) => {
      b.milestone.pending[0].subject = 123;
    },
  ],
  "contract id": [
    1,
    (b) => {
      b.detail.contract.id = "wrong";
    },
  ],
  "buyer id": [
    1,
    (b) => {
      delete b.detail.contract.buyer.id;
    },
  ],
  "contract milestone membership": [
    1,
    (b) => {
      b.detail.milestones = [];
    },
  ],
  "duplicate contract milestone": [
    1,
    (b) => {
      b.detail.milestones.push(b.detail.milestones[0]);
    },
  ],
  "linked milestone contract": [
    1,
    (b) => {
      b.detail.milestones[0].contractId = "wrong";
    },
  ],
  "eligibility milestone id": [
    2,
    (b) => {
      b.eligibility.milestoneId = "wrong";
    },
  ],
  "eligibility contract id": [
    2,
    (b) => {
      b.eligibility.contractId = "wrong";
    },
  ],
  "eligibility boolean": [
    2,
    (b) => {
      b.eligibility.eligible = "true";
    },
  ],
  "eligibility status": [
    2,
    (b) => {
      b.eligibility.status = "UNKNOWN";
    },
  ],
  "changed status snapshot": [
    2,
    (b) => {
      b.eligibility.status = "PAID_WITH_PENALTY";
    },
  ],
  "decision milestone": [
    4,
    (b) => {
      b.decision.milestoneId = "wrong";
    },
  ],
  "missing evaluation": [
    4,
    (b) => {
      delete b.decision.evaluationId;
    },
  ],
  "decision money": [
    4,
    (b) => {
      b.decision.amounts.payableVnd = "1.01";
    },
  ],
  "planned amount mismatch": [
    4,
    (b) => {
      b.decision.amounts.plannedVnd = b.decision.amounts.payableVnd = "102";
    },
  ],
  "missing rule version": [
    4,
    (b) => {
      delete b.decision.reproducibility.ruleSet.version;
    },
  ],
  "missing decision hash": [
    4,
    (b) => {
      delete b.decision.reproducibility.decisionSha256;
    },
  ],
};
for (const [name, [step, change]] of Object.entries(invalid)) {
  test(`rejects invalid ${name}`, async (t) => {
    const f = await fixture(t, { change });
    const code =
      name === "decision milestone"
        ? "DECISION_MILESTONE_MISMATCH"
        : name === "planned amount mismatch"
          ? "DECISION_PLANNED_AMOUNT_MISMATCH"
          : "UPSTREAM_ERROR";
    await rejected(f.source.confirm(f.request), 502, code);
    assert.equal(f.calls.length, step + 1);
    assert.ok(f.calls.every((c) => c.method === "GET"));
  });
}

for (const [step, status, code] of [
  [0, 404, "MILESTONE_NOT_FOUND"],
  [0, 403, "CONTRACT_ACCESS_DENIED"],
  [1, 403, "CONTRACT_ACCESS_DENIED"],
  [2, 403, "PERMISSION_DENIED"],
  [2, 403, "BUYER_ONLY"],
  [3, 401, "AUTHENTICATION_REQUIRED"],
  [3, 403, "PERMISSION_DENIED"],
  [3, 403, "CONTRACT_ACCESS_DENIED"],
  [3, 404, "CONTRACT_NOT_FOUND"],
  [4, 401, "AUTHENTICATION_REQUIRED"],
  [4, 403, "PERMISSION_DENIED"],
  [4, 404, "DECISION_NOT_FOUND"],
  [0, 503, "UPSTREAM_UNAVAILABLE"],
  [3, 503, "UPSTREAM_UNAVAILABLE"],
  [4, 503, "UPSTREAM_UNAVAILABLE"],
]) {
  test(`passes ${code} at step ${step + 1} without retry`, async (t) => {
    const f = await fixture(t, { failure: { step, status, code } });
    await rejected(f.source.confirm(f.request), status, code);
    assert.equal(f.calls.length, step + 1);
  });
}

for (const step of [0, 3, 4]) {
  test(`timeout at step ${step + 1} never retries or confirms`, async (t) => {
    const f = await fixture(t, { failure: { step, status: 200 }, delay: 250 });
    await rejected(f.source.confirm(f.request), 504, "UPSTREAM_TIMEOUT");
    assert.equal(f.calls.length, step + 1);
  });
}

test("local buyer check uses Execution contract, not caller-supplied scope", async (t) => {
  const f = await fixture(t);
  f.request.actor = actor("FINANCE_APPROVER", "other-org");
  await rejected(f.source.confirm(f.request), 403, "BUYER_ONLY");
  assert.equal(f.calls.length, 2);
});

test("HOLD cannot become a confirmation", async (t) => {
  const f = await fixture(t, {
    change: (b) => {
      b.decision.decision = "HOLD";
      b.decision.paysOut = false;
      b.decision.amounts.payableVnd = "0";
      sealDecision(b.decision);
    },
  });
  await rejected(f.source.confirm(f.request), 409, "DECISION_NOT_PAYABLE");
  assert.equal(f.calls.length, 5);
});

// Integrates the real orders service and file repository without POSTing /payment-orders.
for (const mode of [
  "eligible",
  "ineligible",
  "missing-decision",
  "upstream-error",
]) {
  test(`orders service stores no order, audit or outbox for ${mode}, including concurrent attempts`, async (t) => {
    const f = await fixture(t, {
      change: (b) => {
        if (mode === "ineligible") b.eligibility.eligible = false;
      },
      failure:
        mode === "missing-decision"
          ? { step: 4, status: 404, code: "DECISION_NOT_FOUND" }
          : mode === "upstream-error"
            ? { step: 0, status: 503, code: "UPSTREAM_UNAVAILABLE" }
            : undefined,
    });
    const box = await sandbox();
    const repo = await storage();
    try {
      const orders = new PaymentOrdersService(
        repo,
        new BaseService(repo),
        f.source,
      );
      const outcome = await Promise.allSettled(
        ["same-key", "same-key", "other-key"].map((key) =>
          orders.create(
            f.request.milestoneId,
            f.request.actor,
            f.request.token,
            key,
          ),
        ),
      );
      assert.ok(outcome.every((o) => o.status === "rejected"));
      for (const collection of ["payments", "audit", "outbox"])
        assert.deepEqual(await repo.list(collection), []);
      assert.ok(f.calls.every((c) => c.method === "GET"));
    } finally {
      await repo.onModuleDestroy();
      await box.drop();
    }
  });
}

test("default runtime source reads EXECUTION_URL and DECISION_URL but remains blocked", async (t) => {
  const f = await fixture(t);
  const previous = {
    execution: process.env.EXECUTION_URL,
    decision: process.env.DECISION_URL,
  };
  const box = await sandbox();
  process.env.EXECUTION_URL = process.env.DECISION_URL = f.base;
  let service;
  try {
    service = await serve();
    const source = service.app.get(sourceModule.PayableMilestoneSource);
    assert.ok(source instanceof ReadOnlyPayableMilestoneSource);
    await rejected(source.confirm(f.request), 503, "UPSTREAM_UNAVAILABLE");
    assert.deepEqual(
      f.calls.map((c) => c.url),
      f.confirmRoutes,
    );
  } finally {
    if (service) await service.close();
    await box.drop();
    for (const [name, value] of [
      ["EXECUTION_URL", previous.execution],
      ["DECISION_URL", previous.decision],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
