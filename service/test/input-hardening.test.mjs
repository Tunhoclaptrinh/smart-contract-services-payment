// Amounts from the source and milestone ids from the client are refused before anything is written.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MAX_CONTRACT_VND } from "@sc/nest-common";
import {
  actor,
  FakeSource,
  payable,
  sandbox,
  serve,
  stored,
} from "./helpers.mjs";
import orderModule from "../dist/payment-orders/payment-order.js";

let box, service, source;
let amount = "891900000";
before(async () => {
  box = await sandbox();
  source = new FakeSource((id) =>
    payable(id, { decision: { payableVnd: amount } }),
  );
  service = await serve(source);
});
after(async () => {
  await service.close();
  await box.drop();
});

let n = 0;
const key = () => `key-harden-${String(++n).padStart(5, "0")}`;
const written = async () => ({
  payments: await stored("payments"),
  outbox: await stored("outbox"),
  created: (await stored("audit")).filter(
    (e) => e.action === "PAYMENT_ORDER_CREATE",
  ),
});

const above = (BigInt(MAX_CONTRACT_VND) + 1n).toString();
const refusedAmounts = {
  "one dong above MAX_CONTRACT_VND": above,
  "same length as the limit but larger": "9".repeat(MAX_CONTRACT_VND.length),
  "one digit longer than the limit": "1" + "0".repeat(MAX_CONTRACT_VND.length),
  "10,000 digits": "9".repeat(10_000),
  "two million digits": "9".repeat(2_000_000),
  "a long run of zeros": "0".repeat(10_000),
  "leading zero": "0100",
  "two zeros": "00",
  "a decimal": "100.5",
  negative: "-1",
  "grouped digits": "1.000.000",
  "scientific notation": "1e9",
  "surrounding space": " 100 ",
  "trailing newline": "100\n",
  "full width digits": "１００",
  empty: "",
  "a number": 100,
  null: null,
};
for (const [name, value] of Object.entries(refusedAmounts)) {
  test(`amount refused: ${name}`, async () => {
    const milestone = `amt-${++n}`;
    const idem = key();
    const before = await written();
    amount = value;
    const res = await service.create(milestone, idem);
    assert.equal(res.status, 502, `${res.status} ${res.body.code}`);
    assert.equal(res.body.code, "UPSTREAM_ERROR");
    assert.deepEqual(await written(), before);
    // The key was freed: the same request succeeds once the source answers properly.
    amount = "100";
    assert.equal((await service.create(milestone, idem)).status, 201);
  });
}

for (const value of ["1", "891900000", "999999999999", MAX_CONTRACT_VND]) {
  test(`amount accepted and kept exactly: ${value}`, async () => {
    const milestone = `ok-${++n}`;
    amount = value;
    const res = await service.create(milestone, key());
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.amountVnd, value);
    const { payments, outbox } = await written();
    assert.equal(
      payments.find((o) => o.milestoneId === milestone).amountVnd,
      value,
    );
    assert.equal(
      outbox.find((r) => r.event.data.milestoneId === milestone).event.data
        .amountVnd,
      value,
    );
  });
}

// No rule about a zero amount has been decided: this records what happens today.
test("a zero amount is still accepted (policy pending)", async () => {
  amount = "0";
  const res = await service.create(`zero-${++n}`, key());
  assert.equal(res.status, 201);
  assert.equal(res.body.data.amountVnd, "0");
});

test("the amount check is exported as one rule", () => {
  const { isStorableAmount } = orderModule;
  assert.equal(isStorableAmount(MAX_CONTRACT_VND), true);
  assert.equal(isStorableAmount(above), false);
  assert.equal(isStorableAmount("9".repeat(20_000_000)), false);
});

test("an oversized amount is never converted to a number", () => {
  const { isStorableAmount } = orderModule;
  const original = globalThis.BigInt;
  let longest = 0;
  globalThis.BigInt = (value) => {
    longest = Math.max(longest, String(value).length);
    return original(value);
  };
  try {
    assert.equal(isStorableAmount("9".repeat(10_000)), false);
    assert.equal(longest, 0, "judged by its length alone");
    assert.equal(isStorableAmount(above), false);
    assert.equal(longest, above.length, "the probe does see conversions");
  } finally {
    globalThis.BigInt = original;
  }
});

const refusedIds = {
  empty: "",
  "spaces only": "   ",
  "tab and newline only": "\t\n",
  "no-break space only": " ",
  "trailing space": "WS-1 ",
  "leading space": " WS-1",
  "trailing newline": "WS-1\n",
  "leading tab": "\tWS-1",
  "trailing no-break space": "WS-1 ",
  "trailing ideographic space": "WS-1　",
  "over 2000 bytes": "m".repeat(2001),
  "over 2000 bytes in fewer characters": "ế".repeat(700),
  "a NUL character": "WS\u0000-1",
  "an unpaired surrogate": "WS-\ud800",
};
for (const [name, milestoneId] of Object.entries(refusedIds)) {
  test(`milestone id refused: ${name}`, async () => {
    amount = "100";
    const idem = key();
    const calls = source.calls.length;
    const before = await written();
    const res = await service.create(milestoneId, idem);
    assert.equal(res.status, 400, `${res.status} ${res.body.code}`);
    assert.equal(res.body.errors[0].field, "milestoneId");
    assert.equal(source.calls.length, calls, "the source is not asked");
    assert.deepEqual(await written(), before);
    assert.equal((await service.create(`freed-${++n}`, idem)).status, 201);
  });
}

test("a padded variant of an ordered milestone cannot become a second order", async () => {
  amount = "100";
  assert.equal((await service.create("WS-9", key())).status, 201);
  for (const variant of ["WS-9 ", " WS-9", "WS-9\t", "WS-9 "])
    assert.equal(
      (await service.create(variant, key())).status,
      400,
      JSON.stringify(variant),
    );
  const again = await service.create("WS-9", key());
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "ORDER_EXISTS");
  const rows = await stored("payments");
  assert.equal(rows.filter((o) => o.milestoneId.trim() === "WS-9").length, 1);
});

const upstreamIds = {
  "Data Pack": "MS0020",
  "execution, UUID contract": "123e4567-e89b-12d3-a456-426614174000:12",
  "execution, 60 character contract id": `${"c".repeat(60)}:8`,
  "inner space": "HD 2026:1",
  "exactly 2000 bytes": "m".repeat(2000),
  "2000 bytes of three-byte characters": "ế".repeat(666) + "mm",
};
for (const [name, milestoneId] of Object.entries(upstreamIds)) {
  test(`milestone id accepted: ${name}`, async () => {
    amount = "100";
    const res = await service.create(milestoneId, key());
    assert.equal(res.status, 201, `${res.status} ${res.body.code}`);
    assert.equal(res.body.data.milestoneId, milestoneId);
    const found = await service.call(
      `/payment-orders?milestoneId=${encodeURIComponent(milestoneId)}`,
    );
    assert.equal(found.status, 200);
    assert.equal(found.body.data.total, 1);
  });
}

test("the list filter takes the same ids", async () => {
  for (const bad of ["%20", "WS-9%20", "m".repeat(2001)]) {
    const res = await service.call(`/payment-orders?milestoneId=${bad}`);
    assert.equal(res.status, 400, bad.slice(0, 20));
  }
});

test("isolation and replay are unchanged for a valid request", async () => {
  amount = "100";
  const idem = key();
  const first = await service.create("iso-1", idem);
  const replay = await service.create("iso-1", idem);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(replay.body.data, first.body.data);
  assert.equal(
    (await service.create("iso-1 ", idem)).body.code,
    "IDEMPOTENCY_KEY_REUSED",
  );
  const outsider = actor("FINANCE_APPROVER", "org-other", "u-finance");
  assert.equal(
    (await service.create("iso-1", idem, { as: outsider })).status,
    403,
  );
  assert.equal(
    (
      await service.call(`/payment-orders/${first.body.data.id}`, {
        as: outsider,
      })
    ).status,
    404,
  );
});
