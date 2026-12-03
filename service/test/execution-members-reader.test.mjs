import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { auditContext, ServiceClient } from "@sc/nest-common";
import membersModule from "../dist/payment-orders/execution-members-reader.js";

const { ExecutionMembersReader, buyerAssignment } = membersModule;
const contractId = "APP-MEMBERS-1";
const member = (overrides = {}) => ({
  userId: "u-buyer",
  side: "BUYER",
  duty: "EXECUTOR",
  milestones: [1],
  ...overrides,
});

async function fixture(
  t,
  { body, status = 200, delay = 0, timeoutMs = 1000, errorCode } = {},
) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, headers: req.headers });
    const timer = setTimeout(() => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          status >= 400
            ? {
                code:
                  errorCode ??
                  (status === 403
                    ? "CONTRACT_ACCESS_DENIED"
                    : "CONTRACT_NOT_FOUND"),
              }
            : { success: true, data: body },
        ),
      );
    }, delay);
    res.on("close", () => clearTimeout(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    calls,
    reader: new ExecutionMembersReader(
      new ServiceClient(
        "execution",
        `http://127.0.0.1:${server.address().port}`,
        {
          timeoutMs,
          retries: 0,
        },
      ),
    ),
  };
}

async function rejects(promise, status, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.getStatus(), status);
    assert.ok(JSON.stringify(error.getResponse()).includes(code));
    return true;
  });
}

test("reads members with encoded contract ID and forwards user token/request ID using GET", async (t) => {
  const encodedContractId = "APP MEMBERS/1";
  const body = { contractId: encodedContractId, members: [member()] };
  const { reader, calls } = await fixture(t, { body });
  const found = await auditContext.run(
    { requestId: "tv5-members-1", method: "GET", path: "/preflight" },
    () => reader.read(encodedContractId, "user-token"),
  );
  assert.deepEqual(found, {
    contractId: encodedContractId,
    members: [member()],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "/api/v1/executions/APP%20MEMBERS%2F1/members");
  assert.equal(calls[0].headers.authorization, "Bearer user-token");
  assert.equal(calls[0].headers["x-request-id"], "tv5-members-1");
});

test("accepts an empty members list without manufacturing any member", async (t) => {
  const { reader } = await fixture(t, { body: { contractId, members: [] } });
  assert.deepEqual(await reader.read(contractId, "token"), {
    contractId,
    members: [],
  });
});

test("preserves null duty, null milestone scope, order, side, and unknown duty text", async (t) => {
  const source = [
    member({ userId: "u-null-duty", duty: null, milestones: null }),
    member({ userId: "u-unknown-duty", duty: "NEW_DUTY", milestones: [3, 1] }),
  ];
  const { reader } = await fixture(t, {
    body: { contractId, members: source },
  });
  assert.deepEqual((await reader.read(contractId, "token")).members, source);
  assert.deepEqual(source[1].milestones, [3, 1]);
});

for (const duty of ["EXECUTOR", "APPROVER", "REPRESENTATIVE"]) {
  test(`preserves BUYER ${duty} without deriving payment permission from duty`, async (t) => {
    const { reader } = await fixture(t, {
      body: { contractId, members: [member({ duty })] },
    });
    const snapshot = await reader.read(contractId, "token");
    assert.equal(snapshot.members[0].duty, duty);
    assert.equal(buyerAssignment(snapshot, "u-buyer", 1), "ASSIGNED");
    // Assignment is only a sequence-scope result. This reader has no permission-granting API.
    assert.equal("payments:transfer" in snapshot.members[0], false);
  });
}

test("preserves multiple duties for the same user as distinct signed rows", async (t) => {
  const rows = [
    member({ duty: "EXECUTOR", milestones: [1] }),
    member({ duty: "APPROVER", milestones: [2] }),
  ];
  const { reader } = await fixture(t, {
    body: { contractId, members: rows },
  });
  const snapshot = await reader.read(contractId, "token");
  assert.deepEqual(snapshot.members, rows);
  assert.equal(buyerAssignment(snapshot, "u-buyer", 1), "ASSIGNED");
  assert.equal(buyerAssignment(snapshot, "u-buyer", 2), "ASSIGNED");
  assert.equal(buyerAssignment(snapshot, "u-buyer", 3), "NOT_ASSIGNED");
});

test("preserves SUPPLIER role and never counts it as a BUYER milestone assignment", async (t) => {
  const row = member({ side: "SUPPLIER", duty: "REPRESENTATIVE" });
  const { reader } = await fixture(t, {
    body: { contractId, members: [row] },
  });
  const snapshot = await reader.read(contractId, "token");
  assert.deepEqual(snapshot.members, [row]);
  assert.equal(buyerAssignment(snapshot, "u-buyer", 1), "NOT_ASSIGNED");
});

for (const [status, code] of [
  [403, "CONTRACT_ACCESS_DENIED"],
  [403, "PERMISSION_DENIED"],
  [404, "CONTRACT_NOT_FOUND"],
]) {
  test(`passes Execution ${status} ${code} through unchanged`, async (t) => {
    const { reader, calls } = await fixture(t, { status, errorCode: code });
    await rejects(reader.read(contractId, "token"), status, code);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
  });
}

test("times out without retry and uses GET only", async (t) => {
  const { reader, calls } = await fixture(t, {
    body: { contractId, members: [] },
    delay: 250,
    timeoutMs: 50,
  });
  await rejects(reader.read(contractId, "token"), 504, "UPSTREAM_TIMEOUT");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
});

for (const [name, body] of [
  ["missing contract ID", { members: [] }],
  ["wrong contract ID", { contractId: "OTHER", members: [] }],
  ["missing members", { contractId }],
  ["null members", { contractId, members: null }],
  ["members object", { contractId, members: {} }],
  [
    "missing user ID",
    { contractId, members: [{ side: "BUYER", duty: null, milestones: [1] }] },
  ],
  [
    "missing side",
    { contractId, members: [{ userId: "u", duty: null, milestones: [1] }] },
  ],
  ["unknown side", { contractId, members: [member({ side: "OTHER" })] }],
  [
    "missing duty",
    { contractId, members: [{ userId: "u", side: "BUYER", milestones: [1] }] },
  ],
  [
    "missing milestone scope",
    { contractId, members: [{ userId: "u", side: "BUYER", duty: null }] },
  ],
  [
    "noninteger sequence",
    { contractId, members: [member({ milestones: [1.5] })] },
  ],
  [
    "milestone ID instead of sequence",
    { contractId, members: [member({ milestones: ["MS0415"] })] },
  ],
]) {
  test(`rejects malformed members response: ${name}`, async (t) => {
    const { reader, calls } = await fixture(t, { body });
    const code =
      body.contractId === "OTHER"
        ? "MEMBERS_CONTRACT_MISMATCH"
        : "UPSTREAM_ERROR";
    await rejects(reader.read(contractId, "token"), 502, code);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
  });
}

test("classifies explicit BUYER sequence assignment without consulting duty", () => {
  const snapshot = {
    contractId,
    members: [member({ duty: null, milestones: [1] })],
  };
  assert.equal(buyerAssignment(snapshot, "u-buyer", 1), "ASSIGNED");
  assert.equal(buyerAssignment(snapshot, "u-buyer", 2), "NOT_ASSIGNED");
});

test("does not treat SUPPLIER membership as BUYER assignment", () => {
  const snapshot = {
    contractId,
    members: [member({ side: "SUPPLIER", milestones: [1] })],
  };
  assert.equal(buyerAssignment(snapshot, "u-buyer", 1), "NOT_ASSIGNED");
});

test("returns unknown scope for milestones:null, never contract-wide assignment", () => {
  const snapshot = { contractId, members: [member({ milestones: null })] };
  assert.equal(buyerAssignment(snapshot, "u-buyer", 1), "SCOPE_UNKNOWN");
});

test("reports a user absent from BUYER members as unassigned", () => {
  const snapshot = {
    contractId,
    members: [member({ userId: "someone-else" })],
  };
  assert.equal(buyerAssignment(snapshot, "u-buyer", 1), "NOT_ASSIGNED");
});

test("an explicit sequence match wins over an unknown scope row for that user", () => {
  const snapshot = {
    contractId,
    members: [member({ milestones: null }), member({ milestones: [2] })],
  };
  assert.equal(buyerAssignment(snapshot, "u-buyer", 2), "ASSIGNED");
  assert.equal(buyerAssignment(snapshot, "u-buyer", 3), "SCOPE_UNKNOWN");
});
