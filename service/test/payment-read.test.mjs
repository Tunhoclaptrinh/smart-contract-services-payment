import { test } from "node:test";
import assert from "node:assert/strict";
import { actor, sandbox, serve, stored } from "./helpers.mjs";

// Real Payment HTTP routes in isolated test storage. Actors are test JWT fixtures, not grants
// or modifications to Identity/demo accounts. This suite sends GET only and creates no order.
test("Payment GET list/detail enforce auth and scope without creating orders", async () => {
  const box = await sandbox();
  const service = await serve();
  try {
    const health = await service.call("/health", { as: null });
    assert.equal(health.status, 200);
    assert.equal(health.body.data.service, "payment");

    const anonymous = await service.call("/payment-orders", { as: null });
    assert.equal(anonymous.status, 401);
    const denied = await service.call("/payment-orders", {
      as: actor("CONTRACT_OWNER"),
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "PERMISSION_DENIED");

    const list = await service.call("/payment-orders");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.data, {
      items: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 0,
    });
    assert.equal(list.body.success, true);
    assert.equal(typeof list.body.requestId, "string");
    const missing = await service.call("/payment-orders/no-such-order");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "RECORD_NOT_FOUND");
    assert.match(
      missing.headers.get("content-type"),
      /application\/problem\+json/,
    );
    for (const collection of ["payments", "outbox"])
      assert.deepEqual(await stored(collection), []);
  } finally {
    await service.close();
    await box.drop();
  }
});
