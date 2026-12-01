// Members come from execution, not from the client: they are checked before anything is written.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeSource, payable, sandbox, serve, stored } from "./helpers.mjs";

let box, service, members;
before(async () => {
  box = await sandbox();
  service = await serve(new FakeSource((id) => payable(id, { members })));
});
after(async () => {
  await service.close();
  await box.drop();
});

const valid = { userId: "u-1", side: "BUYER", duty: "APPROVER" };
const rejected = {
  "members missing": undefined,
  "members null": null,
  "members empty": [],
  "members an object": { userId: "u-1" },
  "members a string": "u-1",
  "member null": [null],
  "member a string": ["u-1"],
  "member an array": [["u-1"]],
  "userId missing": [{ side: "BUYER" }],
  "userId a number": [{ userId: 7 }],
  "userId empty": [{ userId: "" }],
  "userId blank": [{ userId: "   " }],
  "side a number": [{ userId: "u-1", side: 123 }],
  "side null": [{ userId: "u-1", side: null }],
  "side outside the enum": [{ userId: "u-1", side: "BANK" }],
  "side in lower case": [{ userId: "u-1", side: "buyer" }],
  "side an array": [{ userId: "u-1", side: ["BUYER"] }],
  "duty an object": [{ userId: "u-1", duty: {} }],
  "duty a number": [{ userId: "u-1", duty: 1 }],
  "duty null": [{ userId: "u-1", duty: null }],
  "duty an array": [{ userId: "u-1", duty: ["APPROVER"] }],
  "one bad member among good ones": [valid, { userId: "u-2", side: 123 }],
};

let n = 0;
for (const [name, value] of Object.entries(rejected)) {
  test(`rejected: ${name}`, async () => {
    const milestone = `m-bad-${++n}`;
    const key = `key-member-bad-${n}`;
    members = value;
    // `payable()` has its own members; `undefined` here really removes them.
    const res = await service.create(milestone, key);
    assert.equal(res.status, 502, JSON.stringify(res.body));
    assert.equal(res.body.code, "UPSTREAM_ERROR");
    const has = (row) => JSON.stringify(row).includes(`"${milestone}"`);
    assert.deepEqual((await stored("payments")).filter(has), []);
    assert.deepEqual((await stored("outbox")).filter(has), []);
    assert.ok(
      !(await stored("audit")).some(
        (e) => e.action === "PAYMENT_ORDER_CREATE" && has(e),
      ),
    );
    // The refusal freed the key: the same request works once the source answers properly.
    members = [valid];
    assert.equal((await service.create(milestone, key)).status, 201);
  });
}

const accepted = {
  "buyer with a duty": [valid],
  "supplier without a duty": [{ userId: "u-2", side: "SUPPLIER" }],
  "user id only": [{ userId: "u-3" }],
  "any duty text": [{ userId: "u-4", side: "BUYER", duty: "REPRESENTATIVE" }],
  "one user with two duties": [valid, { ...valid, duty: "EXECUTOR" }],
};
for (const [name, value] of Object.entries(accepted)) {
  test(`accepted: ${name}`, async () => {
    const milestone = `m-good-${++n}`;
    members = value;
    const res = await service.create(milestone, `key-member-good-${n}`);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.members, value);
    const row = (await stored("payments")).find(
      (o) => o.milestoneId === milestone,
    );
    assert.deepEqual(row.members, value);
  });
}

test("package fields payment does not use are dropped, not stored", async () => {
  members = [{ ...valid, milestones: [1], eventTypes: ["INVOICE"] }];
  const res = await service.create("m-extra-fields", "key-member-extra");
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.data.members, [valid]);
});

test("the client cannot send members", async () => {
  const res = await service.call("/payment-orders", {
    method: "POST",
    key: "key-member-client",
    body: { milestoneId: "m-client", members: [valid] },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.errors[0].code, "UNKNOWN_FIELD");
});
