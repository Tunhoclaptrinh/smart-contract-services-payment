import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { ServiceClient, auditContext } from "@sc/nest-common";
import { decisionDigest, sealDecision } from "./decision-fixture.mjs";
import readerModule from "../dist/payment-orders/decision-reader.js";

const { DecisionReader } = readerModule;
const expected = {
  milestoneId: "contract:1",
  contractId: "contract",
};
const evaluationId = "41173012-b6dc-486d-b35b-bce069d440d7";
const pinned = { ...expected, evaluationId };
const result = () =>
  sealDecision({
    ...expected,
    evaluationId,
    persisted: true,
    dryRun: false,
    decision: "RELEASE",
    paysOut: true,
    reasonCode: "PAYMENT_READY",
    ruleId: "release",
    milestoneStatus: "ELIGIBLE_FOR_PAYMENT",
    facts: { evidence: ["proof-1"] },
    amounts: { plannedVnd: "101", payableVnd: "101", penaltyVnd: "0" },
    reproducibility: {
      decisionSha256: "a".repeat(64),
      factsSha256: "c".repeat(64),
      ruleSet: { id: "rs-1", version: "1", sha256: "b".repeat(64) },
    },
  });

// HTTP stand-in verifies the adapter contract, not an end-to-end deployment.
async function fixture(
  t,
  { body = result(), status = 200, delay = 0, timeoutMs = 1000 } = {},
) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ url: req.url, method: req.method, headers: req.headers });
    const timer = setTimeout(() => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        JSON.stringify(status < 400 ? { success: true, data: body } : body),
      );
    }, delay);
    res.on("close", () => clearTimeout(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    url,
    reader: new DecisionReader(
      new ServiceClient("decision", url, { timeoutMs, retries: 0 }),
    ),
  };
}

function rejects(reader, status, code, expectation = expected) {
  return assert.rejects(reader.read(expectation, "user-token"), (error) => {
    assert.equal(error.getStatus(), status);
    assert.ok(JSON.stringify(error.getResponse()).includes(code));
    return true;
  });
}

test("reads RELEASE with the user token and request id, using GET only", async (t) => {
  const { reader, calls } = await fixture(t);
  const found = await auditContext.run(
    { requestId: "tv5-reader-1", method: "POST", path: "/payment-orders" },
    () => reader.read(expected, "user-token"),
  );
  assert.deepEqual(found, {
    evaluationId,
    decision: "RELEASE",
    decisionSha256: decisionDigest(result()),
    payableVnd: "101",
    factsSha256: "c".repeat(64),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "/api/v1/decisions/contract%3A1");
  assert.equal(calls[0].headers.authorization, "Bearer user-token");
  assert.equal(calls[0].headers["x-request-id"], "tv5-reader-1");
});

test("reads exactly the pinned evaluation ID with GET only", async (t) => {
  const { reader, calls } = await fixture(t);
  const found = await auditContext.run(
    {
      requestId: "tv5-pinned-evaluation",
      method: "POST",
      path: "/payment-orders",
    },
    () => reader.read(pinned, "user-token"),
  );
  assert.deepEqual(found, {
    evaluationId,
    decision: "RELEASE",
    decisionSha256: decisionDigest(result()),
    payableVnd: "101",
    factsSha256: "c".repeat(64),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, `/api/v1/evaluations/${evaluationId}`);
  assert.equal(calls[0].headers.authorization, "Bearer user-token");
  assert.equal(calls[0].headers["x-request-id"], "tv5-pinned-evaluation");
});

test("reads PENALTY without rounding or changing the amount", async (t) => {
  const body = result();
  body.decision = "PENALTY";
  body.amounts = { plannedVnd: "101", payableVnd: "91", penaltyVnd: "10" };
  const { reader } = await fixture(t, { body: sealDecision(body) });
  assert.equal((await reader.read(expected, "token")).payableVnd, "91");
});

const invalid = {
  "not persisted": (r) => {
    r.persisted = false;
  },
  "dry run": (r) => {
    r.dryRun = true;
  },
  "missing evaluation id": (r) => {
    delete r.evaluationId;
  },
  "invalid evaluation id": (r) => {
    r.evaluationId = "not-a-uuid";
  },
  "wrong milestone": (r) => {
    r.milestoneId = "other";
  },
  "wrong contract": (r) => {
    r.contractId = "other";
  },
  "missing payable": (r) => {
    delete r.amounts.payableVnd;
  },
  "numeric money": (r) => {
    r.amounts.payableVnd = 101;
  },
  "fractional money": (r) => {
    r.amounts.payableVnd = "100.5";
  },
  "noncanonical money": (r) => {
    r.amounts.payableVnd = "0101";
  },
  "oversized money": (r) => {
    r.amounts.payableVnd = "9".repeat(100);
  },
  "inconsistent amounts": (r) => {
    r.amounts.penaltyVnd = "1";
  },
  "invalid hash": (r) => {
    r.reproducibility.decisionSha256 = "bad";
  },
  "missing hash": (r) => {
    delete r.reproducibility.decisionSha256;
  },
  "unknown decision": (r) => {
    r.decision = "UNKNOWN";
  },
  "nonpaying RELEASE": (r) => {
    r.paysOut = false;
  },
};
for (const [name, change] of Object.entries(invalid)) {
  test(`refuses ${name}`, async (t) => {
    const body = result();
    change(body);
    const { reader } = await fixture(t, { body });
    const code =
      name === "wrong milestone"
        ? "DECISION_MILESTONE_MISMATCH"
        : name === "wrong contract"
          ? "DECISION_CONTRACT_MISMATCH"
          : "UPSTREAM_ERROR";
    await rejects(reader, 502, code, pinned);
  });
}

for (const decision of ["HOLD", "REJECT"]) {
  test(`refuses ${decision}`, async (t) => {
    const body = result();
    body.decision = decision;
    body.paysOut = false;
    body.amounts.payableVnd = "0";
    const { reader } = await fixture(t, { body: sealDecision(body) });
    await rejects(reader, 409, "DECISION_NOT_PAYABLE", pinned);
  });
}

test("refuses a different response ID from the exact-by-ID endpoint", async (t) => {
  const body = sealDecision({
    ...result(),
    evaluationId: "5bf28517-85eb-48de-a830-911356d458cf",
  });
  const { reader, calls } = await fixture(t, { body });
  await rejects(reader, 502, "DECISION_EVALUATION_MISMATCH", pinned);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, `/api/v1/evaluations/${evaluationId}`);
});

test("refuses a malformed requested evaluation ID without making an upstream call", async (t) => {
  const { reader, calls } = await fixture(t);
  await rejects(reader, 502, "UPSTREAM_ERROR", {
    ...expected,
    evaluationId: "not-a-uuid",
  });
  assert.equal(calls.length, 0);
});

test("preserves a missing exact evaluation as 404 without falling back to latest", async (t) => {
  const { reader, calls } = await fixture(t, {
    status: 404,
    body: { code: "DECISION_NOT_FOUND" },
  });
  await rejects(reader, 404, "DECISION_NOT_FOUND", pinned);
  assert.deepEqual(
    calls.map(({ method, url }) => ({ method, url })),
    [{ method: "GET", url: `/api/v1/evaluations/${evaluationId}` }],
  );
});

test("preserves organization-scoped 404 for an exact evaluation owned elsewhere", async (t) => {
  const { reader, calls } = await fixture(t, {
    status: 404,
    body: { code: "DECISION_NOT_FOUND" },
  });
  await rejects(reader, 404, "DECISION_NOT_FOUND", pinned);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, `/api/v1/evaluations/${evaluationId}`);
  assert.equal(calls[0].headers.authorization, "Bearer user-token");
});

for (const [status, output, code] of [
  [401, 401, "AUTHENTICATION_REQUIRED"],
  [403, 403, "PERMISSION_DENIED"],
  [404, 404, "DECISION_NOT_FOUND"],
  [409, 409, "RULE_VERSION_UNSAFE"],
  [500, 502, "UPSTREAM_ERROR"],
  [502, 502, "UPSTREAM_ERROR"],
  [503, 503, "UPSTREAM_UNAVAILABLE"],
  [504, 504, "UPSTREAM_TIMEOUT"],
]) {
  test(`maps upstream ${status} without retry`, async (t) => {
    const { reader, calls } = await fixture(t, { status, body: { code } });
    await rejects(reader, output, code, pinned);
    assert.equal(calls.length, 1);
  });
}

test("times out without retry", async (t) => {
  const { reader, calls } = await fixture(t, { delay: 250, timeoutMs: 50 });
  await rejects(reader, 504, "UPSTREAM_TIMEOUT", pinned);
  assert.equal(calls.length, 1);
});

test("refuses an unreachable service", async () => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  const reader = new DecisionReader(
    new ServiceClient("decision", `http://127.0.0.1:${port}`, { retries: 0 }),
  );
  await rejects(reader, 503, "UPSTREAM_UNAVAILABLE", pinned);
});

test("default client reads DECISION_URL", async (t) => {
  const { url, calls } = await fixture(t);
  const previous = process.env.DECISION_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.DECISION_URL;
    else process.env.DECISION_URL = previous;
  });
  process.env.DECISION_URL = url;
  await new DecisionReader().read(expected, "token");
  assert.equal(calls.length, 1);
});

for (const [name, change] of Object.entries({
  "missing facts hash": (body) => {
    delete body.reproducibility.factsSha256;
  },
  "invalid facts hash": (body) => {
    body.reproducibility.factsSha256 = "bad";
  },
  "missing evidence": (body) => {
    delete body.facts.evidence;
  },
  "missing reason": (body) => {
    delete body.reasonCode;
  },
})) {
  test(`refuses ${name}`, async (t) => {
    const body = result();
    change(body);
    const { reader } = await fixture(t, { body });
    await rejects(reader, 502, "UPSTREAM_ERROR", pinned);
  });
}

test("detects a well-formed but incorrect decision hash", async (t) => {
  const body = result();
  body.reproducibility.decisionSha256 = "0".repeat(64);
  const { reader } = await fixture(t, { body });
  await rejects(reader, 502, "DECISION_HASH_MISMATCH", pinned);
});

for (const field of ["decisionSha256", "factsSha256"]) {
  test(`rejects a ${field} reference belonging to another evaluation`, async (t) => {
    const { reader } = await fixture(t);
    await assert.rejects(
      reader.read({ ...pinned, [field]: "0".repeat(64) }, "token"),
      (error) => {
        assert.equal(error.getStatus(), 409);
        assert.match(JSON.stringify(error.getResponse()), /DECISION_CHANGED/);
        return true;
      },
    );
  });
}

test("reads latest with all matching references but cannot establish an Execution lock", async (t) => {
  const body = result();
  const { reader, calls } = await fixture(t, { body });
  const found = await reader.read(
    { ...expected, ...body.reproducibility },
    "token",
  );
  assert.equal(found.evaluationId, evaluationId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
});

test("digest matches reference calculated by Decision main decision_digest", () => {
  assert.equal(
    result().reproducibility.decisionSha256,
    "213fa8755032141de0a3ec02823185647aaa0a55e8ae4dc83c292d52036fea63",
  );
});
