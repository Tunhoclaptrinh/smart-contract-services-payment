import {
  bankSimulatorConfigFromEnv,
  createBankSimulator,
} from "./bank-simulator";

const config = bankSimulatorConfigFromEnv();
const simulator = createBankSimulator(config);
simulator.server.listen(config.port, "127.0.0.1", () => {
  process.stdout.write(
    `bank-simulator listening on 127.0.0.1:${config.port} ` +
      `(delay=${config.delayMs}ms failureRate=${config.failureRate} seed=${config.seed})\n`,
  );
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    simulator.server.close(() => process.exit(0));
  });
}
