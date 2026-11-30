import { loadConfig } from "./config.js";
import { loadWallets } from "./keys.js";
import { runSettlement } from "./settle.js";

/**
 * One-shot settlement runner: executes ONE full HSP payment flow and prints
 * the structured result as JSON. Exit 0 when the payment reached a settled
 * state, 1 otherwise. All step logs go to stderr/stdout via the engine.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const wallets = loadWallets(config);
  const result = await runSettlement({
    config,
    buyer: wallets.buyer,
    worker: wallets.worker,
    amountUsd: process.argv[2],
  });
  console.log("[result] " + JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error("[settle-cli] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
