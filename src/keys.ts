import { readFileSync } from "node:fs";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { SettleAgentConfig } from "./config.js";

/**
 * Wallet loading. Private keys come from env vars (Railway) or from the local
 * keys file (dev). Keys are NEVER logged, printed, or written anywhere.
 */

export interface AgentWallets {
  buyer: PrivateKeyAccount;
  worker: PrivateKeyAccount;
}

interface KeysFileWallet {
  label?: string;
  address?: string;
  privateKey?: string;
  private_key?: string;
}

function keyFromWallet(w: KeysFileWallet): `0x${string}` | undefined {
  const k = w.privateKey ?? w.private_key;
  if (typeof k !== "string") return undefined;
  const v = k.startsWith("0x") ? k : `0x${k}`;
  return /^0x[0-9a-fA-F]{64}$/.test(v) ? (v as `0x${string}`) : undefined;
}

export function loadWallets(config: SettleAgentConfig): AgentWallets {
  let buyerKey = config.buyerPrivateKey;
  let workerKey = config.workerPrivateKey;

  if (!buyerKey || !workerKey) {
    const raw = readFileSync(config.keysFile, "utf8");
    const parsed = JSON.parse(raw) as { wallets?: KeysFileWallet[] } | KeysFileWallet[];
    const list: KeysFileWallet[] = Array.isArray(parsed) ? parsed : (parsed.wallets ?? []);
    for (const w of list) {
      const k = keyFromWallet(w);
      if (!k) continue;
      if (w.label === "buyer" && !buyerKey) buyerKey = k;
      if (w.label === "worker" && !workerKey) workerKey = k;
    }
    // Fallback: positional (wallets[0]=buyer, wallets[1]=worker) if unlabeled.
    if (!buyerKey && list[0]) buyerKey = keyFromWallet(list[0]);
    if (!workerKey && list[1]) workerKey = keyFromWallet(list[1]);
  }

  if (!buyerKey || !workerKey) {
    throw new Error(
      "Missing wallet keys: set BUYER_PRIVATE_KEY / WORKER_PRIVATE_KEY or provide the keys file.",
    );
  }
  return {
    buyer: privateKeyToAccount(buyerKey),
    worker: privateKeyToAccount(workerKey),
  };
}
