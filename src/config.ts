import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * SettleAgent configuration — everything is env-driven with testnet defaults
 * verified on Day 1 (see ../brief.md and the Day 1 verification report).
 *
 * No secrets live in this file. Wallet private keys are loaded from the keys
 * file (KEYS_FILE) or, optionally, from BUYER_PRIVATE_KEY / WORKER_PRIVATE_KEY
 * environment variables. Never commit real keys.
 */

export interface SettleAgentConfig {
  /** HSP Agentic Payment MCP server (Streamable HTTP). No credentials. */
  hspMcpUrl: string;
  /** Network hint used by prior HSP clients (e.g. "hashkey-testnet"). */
  hspMcpNetwork: string;
  /** Free-text team name placed in the Cart Mandate (`merchant_name`). */
  merchantName: string;
  /** HSK Chain testnet JSON-RPC endpoint. */
  hskRpcUrl: string;
  /** HSK Chain testnet chain id (133). */
  hskChainId: number;
  /** Sandbox USDC on HSK testnet (EIP-3009, 6 decimals) — the settlement token. */
  sandboxUsdcAddress: `0x${string}`;
  /** Path to the JSON file holding the buyer/worker testnet keypairs. */
  keysFile: string;
  /** Optional direct key overrides (take precedence over the keys file). */
  buyerPrivateKey?: `0x${string}`;
  workerPrivateKey?: `0x${string}`;
  /** HTTP port for the dashboard/API server (added on Day 2). */
  port: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));
// src/ (tsx) and dist/ (compiled) both sit one level below the project root;
// the keys directory is a sibling of the project root inside hsk-chain-horizon/.
const defaultKeysFile = path.resolve(
  here,
  "..",
  "..",
  "keys",
  "testnet-wallets.json",
);

function asAddress(value: string | undefined, fallback: string): `0x${string}` {
  const v = (value ?? fallback).trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) {
    throw new Error(`Invalid EVM address in config: ${v}`);
  }
  return v as `0x${string}`;
}

function asPrivateKey(value: string | undefined): `0x${string}` | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const v = value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) {
    throw new Error("Invalid private key in environment (expected 0x + 64 hex chars)");
  }
  return v as `0x${string}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SettleAgentConfig {
  return {
    hspMcpUrl: env.HSP_MCP_URL ?? "https://mcp-qa.hashkeymerchant.com/",
    hspMcpNetwork: env.HSP_MCP_NETWORK ?? "hashkey-testnet",
    merchantName: env.MERCHANT_NAME ?? "SettleAgent",
    hskRpcUrl: env.HSK_TESTNET_RPC_URL ?? "https://testnet.hsk.xyz",
    hskChainId: Number(env.HSK_CHAIN_ID ?? "133"),
    sandboxUsdcAddress: asAddress(
      env.SANDBOX_USDC_ADDRESS,
      "0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6",
    ),
    keysFile: env.KEYS_FILE ?? defaultKeysFile,
    buyerPrivateKey: asPrivateKey(env.BUYER_PRIVATE_KEY),
    workerPrivateKey: asPrivateKey(env.WORKER_PRIVATE_KEY),
    port: Number(env.PORT ?? "8787"),
  };
}
