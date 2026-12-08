import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Repository, ServiceClient } from "@sc/nest-common";
import { FakeSource, sandbox, serve } from "./helpers.mjs";
import bankModule from "../dist/bank-simulator/bank-client.js";
import simulatorModule from "../dist/bank-simulator/bank-simulator.js";

const { BankClient } = bankModule;
const { createBankSimulator } = simulatorModule;

/** Test-only local simulator and confirmed-order fixture. No deployed service is contacted. */
export async function settlementHarness(
  t,
  { failureRate = 0, delayMs = 0, timeoutMs = 500, recipients } = {},
) {
  const box = await sandbox();
  const storageEnv = Object.fromEntries(
    ["PG_SCHEMA", "DATA_DIR", "STORAGE_DRIVER", "REPO_ROOT"].map((key) => [
      key,
      process.env[key],
    ]),
  );
  const simulator = createBankSimulator({
    port: 0,
    delayMs,
    failureRate,
    seed: "settlement-events",
  });
  simulator.server.listen(0, "127.0.0.1");
  await once(simulator.server, "listening");
  const url = `http://127.0.0.1:${simulator.server.address().port}`;
  const bank = new BankClient(
    new ServiceClient("settlement-test", url, {
      timeoutMs,
      retries: 0,
      breaker: { failures: 5, windowMs: 1000, openMs: 100 },
    }),
  );
  const source = new FakeSource();
  let payment = await serve(source, bank, recipients);
  t.after(async () => {
    await payment.close();
    simulator.server.closeAllConnections();
    await new Promise((done) => simulator.server.close(done));
    await box.drop();
  });
  async function createOrder(name) {
    const response = await payment.create(name, `key-${name}-000001`);
    if (response.status !== 201) throw Error(JSON.stringify(response.body));
    const order = response.body.data;
    const repo = payment.app.get(Repository);
    await repo.transact(["payment-reservation-intents"], (tables) => {
      tables["payment-reservation-intents"].push({
        id: randomUUID(),
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        orderId: order.id,
        milestoneId: name,
        organizationId: order.organizationId,
        state: "CONFIRMED",
      });
    });
    return order;
  }
  return {
    box,
    bank,
    simulator,
    url,
    createOrder,
    get payment() {
      return payment;
    },
    call: (orderId, path = "", method = "POST", options = {}) =>
      payment.call(`/payment-orders/${orderId}/bank-transfers${path}`, {
        method,
        ...options,
      }),
    async restart() {
      await payment.close();
      Object.assign(process.env, storageEnv);
      payment = await serve(source, bank, recipients);
    },
  };
}
