import {
  bankSimulatorConfigFromEnv,
  createBankSimulator,
} from "./bank-simulator";
import { createBankSimulatorRepositoryFromEnv } from "./bank-simulator-repository";

async function start() {
  const config = bankSimulatorConfigFromEnv();
  const repository = createBankSimulatorRepositoryFromEnv();
  const simulator = createBankSimulator(config, repository);
  await simulator.init();
  simulator.server.listen(config.port, "127.0.0.1", () => {
    process.stdout.write(
      `bank-simulator listening on 127.0.0.1:${config.port} ` +
        `(delay=${config.delayMs}ms failureRate=${config.failureRate} seed=${config.seed})\n`,
    );
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void simulator.close().finally(() => process.exit(0));
    });
  }
}

void start().catch((error: unknown) => {
  process.stderr.write(
    `bank-simulator failed to start: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
