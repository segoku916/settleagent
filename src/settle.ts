import { randomBytes } from "node:crypto";
import {
  createPublicClient,
  getAddress,
  http,
  isAddress,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import { hashkeyTestnet } from "viem/chains";
import type { SettleAgentConfig } from "./config.js";
import { HspMcpClient } from "./mcp-client.js";

/**
 * SettleAgent settlement engine — one full HSP Agentic Payment flow:
 *
 *   get_chain_config → create_order (Cart Mandate, payee = worker)
 *   → get_order → prepare_payment (EIP-712 TransferWithAuthorization)
 *   → verify typed data → buyer signs locally → finalize_payment
 *   → submit_payment (gateway broadcasts on chain 133)
 *   → query_payment polled until payment-safe / payment-finalized / payment-failed
 *   → independent on-chain check: worker USDC balance delta via public RPC.
 *
 * Tool argument/result shapes follow the gateway's live tool schemas
 * (verified against the official guide + a prior team's captured fixtures).
 * Every step is emitted to the log callback AND stdout as `[settle]` lines so
 * Railway deploy logs carry the full evidence trail (ids, statuses, tx hash).
 */

export interface SettleStep {
  at: string;
  step: string;
  title: string;
  detail?: Record<string, unknown>;
}

export interface SettleResult {
  ok: boolean;
  startedAt: string;
  finishedAt?: string;
  merchantName: string;
  payer: string;
  payTo: string;
  amountUsd: string;
  taskRef: string;
  paymentRequestId?: string;
  flowId?: string;
  cartMandateId?: string;
  paymentUrl?: string;
  tokenTotalRaw?: string;
  paymentHash?: string;
  finalStatus?: string;
  attributionVerified?: boolean;
  txHash?: string;
  explorerUrl?: string;
  workerUsdcBefore?: string;
  workerUsdcAfter?: string;
  error?: string;
  steps: SettleStep[];
}

const X402_METHOD = "https://www.x402.org/";
const STOP_STATES = ["payment-safe", "payment-finalized", "payment-failed"];
const POLL_MS = 15_000;
const POLL_TIMEOUT_MS = 10 * 60_000;
/** Never sign for more than the task price + 10% (gateway fee headroom). */
const MAX_OVER_PRICE = 110n; // percent

const ERC20_BALANCE_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

const TRANSFER_WITH_AUTHORIZATION_TYPES = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
] as const;

interface ChainToken {
  chain_id: number;
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  version: string;
  payment_protocol: string;
}

interface PreparedPayment {
  eip712: {
    domain: Record<string, unknown>;
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, unknown>;
  };
  cart_hash: string;
  token_total_raw: string;
  quote_expires_at: string;
  pay_to: string;
  payer: string;
  payment_request_id: string;
  payment_details_id: string;
  payment_details_total: string;
  payment_payload: Record<string, unknown>;
  payment_mandate_contents: Record<string, unknown>;
}

function asRecord(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null) throw new Error(`Expected object, got ${JSON.stringify(v)}`);
  return v as Record<string, unknown>;
}

function uint(v: unknown): bigint | undefined {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  if (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v)) return BigInt(v);
  return undefined;
}

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && isAddress(a) && getAddress(a) === getAddress(b);
}

/** Format a raw 6-decimal amount as a USD decimal string ("100000" -> "0.10"). */
export function formatUsd(raw: bigint, decimals = 6): string {
  const s = raw.toString().padStart(decimals + 1, "0");
  const int = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

/** Parse a USD decimal string ("0.10") to raw units at 6 decimals. */
export function parseUsd(value: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!m) throw new Error(`Invalid USD amount: ${value}`);
  return BigInt(m[1] as string) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

export interface SettleOptions {
  config: SettleAgentConfig;
  buyer: PrivateKeyAccount;
  worker: PrivateKeyAccount;
  /** Task price in USD decimal string, e.g. "0.10". */
  amountUsd?: string;
  taskTitle?: string;
  onStep?: (s: SettleStep) => void;
}

export async function runSettlement(opts: SettleOptions): Promise<SettleResult> {
  const { config, buyer, worker } = opts;
  const amountUsd = opts.amountUsd ?? process.env.SETTLE_AMOUNT_USD ?? "0.10";
  const amountRaw = parseUsd(amountUsd);
  const taskTitle = opts.taskTitle ?? "Translate a product blurb (EN → ID)";
  const steps: SettleStep[] = [];
  const push = (step: string, title: string, detail?: Record<string, unknown>) => {
    const s: SettleStep = { at: new Date().toISOString(), step, title, ...(detail ? { detail } : {}) };
    steps.push(s);
    console.log(`[settle] ${s.at} ${step} ${title}${detail ? ` ${JSON.stringify(detail)}` : ""}`);
    opts.onStep?.(s);
  };

  const result: SettleResult = {
    ok: false,
    startedAt: new Date().toISOString(),
    merchantName: config.merchantName,
    payer: buyer.address,
    payTo: worker.address,
    amountUsd,
    taskRef: `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`,
    steps,
  };
  const fail = (title: string): SettleResult => {
    push("error", title);
    result.error = title;
    result.finishedAt = new Date().toISOString();
    return result;
  };

  const pub = createPublicClient({ chain: hashkeyTestnet, transport: http(config.hskRpcUrl) });
  const usdcBalance = async (who: `0x${string}`): Promise<bigint> =>
    pub.readContract({
      address: config.sandboxUsdcAddress,
      abi: ERC20_BALANCE_ABI,
      functionName: "balanceOf",
      args: [who],
    });

  try {
    result.workerUsdcBefore = (await usdcBalance(worker.address)).toString();
    const buyerUsdc = await usdcBalance(buyer.address);
    push("balances", `Balances before: buyer USDC raw=${buyerUsdc} worker USDC raw=${result.workerUsdcBefore}`, {
      buyerUsdcRaw: buyerUsdc.toString(),
      workerUsdcRaw: result.workerUsdcBefore,
    });
    if (buyerUsdc < amountRaw) {
      return fail(
        `Buyer holds ${buyerUsdc} raw USDC, less than the ${amountRaw} raw needed — fund the buyer wallet with sandbox USDC first (faucet).`,
      );
    }
  } catch (err) {
    return fail(`Balance pre-check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const client = new HspMcpClient(config.hspMcpUrl);
  try {
    await client.connect();
    const server = client.getServerInfo();
    push("mcp_connect", `Connected to HSP MCP (${server ? `${server.name} ${server.version}` : "unknown server"})`);

    const tools = await client.listTools();
    push("tools", `Gateway tools: ${tools.map((t) => t.name).join(", ")}`);

    // 1. Chain config — select our sandbox USDC on chain 133.
    const cfg = asRecord(await client.getChainConfig());
    const tokens = (cfg.tokens as ChainToken[] | null) ?? [];
    const token = tokens.find(
      (t) => t.chain_id === config.hskChainId && sameAddress(t.address, config.sandboxUsdcAddress),
    );
    if (!token) return fail(`get_chain_config has no token ${config.sandboxUsdcAddress} on chain ${config.hskChainId}`);
    if (token.payment_protocol !== "eip3009") return fail(`Token protocol is ${token.payment_protocol}, not eip3009`);
    push("chain_config", `get_chain_config: ${token.symbol} ${token.address} on hashkey-testnet (chain 133, ${token.payment_protocol}, v${token.version})`);

    // 2. Create the order (Cart Mandate naming the worker as payee).
    const cartMandateId = `settleagent-cart-${result.taskRef}`;
    const paymentRequestId = `settleagent-req-${result.taskRef}`;
    const expiresAt = new Date(Date.now() + 55 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const cartContents = {
      id: cartMandateId,
      user_cart_confirmation_required: true,
      payment_request: {
        method_data: [
          {
            supported_methods: X402_METHOD,
            data: {
              x402Version: 2,
              network: config.hspMcpNetwork,
              chain_id: config.hskChainId,
              contract_address: token.address,
              pay_to: worker.address,
              coin: token.symbol,
            },
          },
        ],
        details: {
          id: paymentRequestId,
          display_items: [{ label: taskTitle, amount: { currency: "USD", value: amountUsd } }],
          total: { label: "Total", amount: { currency: "USD", value: amountUsd } },
        },
      },
      cart_expiry: expiresAt,
      merchant_name: config.merchantName,
    };
    const created = asRecord(
      await client.callTool("create_order", {
        merchant_name: config.merchantName,
        pay_to: worker.address,
        cart_mandate: { contents: cartContents },
      }),
    );
    result.flowId = String(created.flow_id ?? "");
    result.paymentRequestId = String(created.payment_request_id ?? paymentRequestId);
    result.cartMandateId = cartMandateId;
    result.paymentUrl = typeof created.payment_url === "string" ? created.payment_url : undefined;
    if (!result.flowId) return fail(`create_order returned no flow_id: ${JSON.stringify(created)}`);
    push("create_order", `Order created: flow_id=${result.flowId} payment_request_id=${result.paymentRequestId}`, {
      flowId: result.flowId,
      paymentRequestId: result.paymentRequestId,
      paymentUrl: result.paymentUrl,
    });

    // 3. Read the order back (guide: always get_order before signing).
    const order = asRecord(await client.callTool("get_order", { flow_id: result.flowId }));
    push("get_order", `Order status: ${String(order.status ?? "unknown")}`, { status: order.status });

    // 4. Prepare the payment — gateway builds the EIP-712 typed data.
    const prep = (await client.callTool("prepare_payment", {
      flow_id: result.flowId,
      payer: buyer.address,
      protocol: "eip3009",
    })) as unknown as PreparedPayment;
    result.tokenTotalRaw = prep.token_total_raw;
    push("prepare_payment", `Prepared: token_total_raw=${prep.token_total_raw} quote_expires_at=${prep.quote_expires_at}`, {
      tokenTotalRaw: prep.token_total_raw,
      paymentDetailsId: prep.payment_details_id,
      paymentDetailsTotal: prep.payment_details_total,
    });

    // 5. Verify the typed data before signing (never sign gateway output blind).
    const problem = checkTypedData(prep, {
      chainId: config.hskChainId,
      tokenAddress: token.address,
      tokenName: token.name,
      tokenVersion: token.version,
      payer: buyer.address,
      payTo: worker.address,
      maxRaw: (amountRaw * MAX_OVER_PRICE) / 100n,
    });
    if (problem) return fail(`Typed-data verification FAILED: ${problem}`);
    push("verify", "Typed data verified: chain, token, from=buyer, to=worker, value=token_total_raw, within cap and validity window");

    // 6. Sign locally with the buyer wallet (key never leaves this process).
    const d = prep.eip712;
    const signature = await buyer.signTypedData({
      domain: {
        name: String(d.domain.name),
        version: String(d.domain.version),
        chainId: Number(d.domain.chainId),
        verifyingContract: getAddress(String(d.domain.verifyingContract)),
      },
      types: { TransferWithAuthorization: [...TRANSFER_WITH_AUTHORIZATION_TYPES] },
      primaryType: "TransferWithAuthorization",
      message: {
        from: getAddress(String(d.message.from)),
        to: getAddress(String(d.message.to)),
        value: uint(d.message.value)!,
        validAfter: uint(d.message.validAfter)!,
        validBefore: uint(d.message.validBefore)!,
        nonce: d.message.nonce as Hex,
      },
    });
    push("sign", "EIP-712 TransferWithAuthorization signed by the buyer wallet locally");

    // 7. Finalize — hand the signed mandate to HSP.
    const finalized = asRecord(
      await client.callTool("finalize_payment", {
        signature,
        payment_payload: prep.payment_payload,
        payment_mandate_contents: prep.payment_mandate_contents,
        cart_hash: prep.cart_hash,
      }),
    );
    const mandateJson = String(finalized.payment_mandate_json ?? "");
    result.paymentHash = typeof finalized.payment_hash === "string" ? finalized.payment_hash : undefined;
    if (!mandateJson) return fail(`finalize_payment returned no payment_mandate_json: ${JSON.stringify(finalized)}`);
    push("finalize_payment", `Finalized: payment_hash=${result.paymentHash ?? "n/a"}`);

    // 8. Submit — the gateway broadcasts the transfer on chain 133.
    const submitted = asRecord(await client.callTool("submit_payment", { payment_mandate_json: mandateJson }));
    push("submit_payment", "Payment submitted to the gateway for broadcast", { response: submitted });

    // 9. Poll query_payment until a stop state.
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    let lastStatus = "";
    while (Date.now() < deadline) {
      const q = asRecord(
        await client.callTool("query_payment", {
          flow_id: result.flowId,
          payment_request_id: result.paymentRequestId,
          expected_merchant_name: config.merchantName,
        }),
      );
      lastStatus = String(q.status ?? "");
      const payment = asRecord(q.payment ?? {});
      if (typeof payment.tx_signature === "string" && payment.tx_signature) {
        result.txHash = payment.tx_signature;
        result.explorerUrl = `https://testnet-explorer.hskchain.net/tx/${payment.tx_signature}`;
      }
      result.attributionVerified = q.attribution_verified === true;
      push("query_payment", `Status: ${lastStatus}`, {
        status: lastStatus,
        txHash: result.txHash,
        attributionVerified: result.attributionVerified,
      });
      if (STOP_STATES.includes(lastStatus)) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    result.finalStatus = lastStatus;

    // 10. Independent on-chain confirmation: worker balance delta.
    try {
      result.workerUsdcAfter = (await usdcBalance(worker.address)).toString();
      push("balances_after", `Worker USDC after: raw=${result.workerUsdcAfter} (before ${result.workerUsdcBefore})`, {
        workerUsdcAfter: result.workerUsdcAfter,
      });
    } catch {
      /* non-fatal */
    }

    result.ok = lastStatus === "payment-safe" || lastStatus === "payment-finalized";
    if (lastStatus === "payment-failed") {
      const q = asRecord({});
      void q;
      result.error = "Gateway reported payment-failed";
    } else if (!result.ok) {
      result.error = `Polling ended without a terminal state (last status: ${lastStatus || "none"})`;
    }
    result.finishedAt = new Date().toISOString();
    push("done", `Settlement ${result.ok ? "COMPLETE" : "INCOMPLETE"}: status=${result.finalStatus} tx=${result.txHash ?? "n/a"}`);
    return result;
  } catch (err) {
    return fail(`Flow error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Pre-signing verification of the gateway's EIP-712 output (mirrors the guide's safety pattern). */
export function checkTypedData(
  prep: PreparedPayment,
  x: {
    chainId: number;
    tokenAddress: string;
    tokenName: string;
    tokenVersion: string;
    payer: string;
    payTo: string;
    maxRaw: bigint;
  },
): string | undefined {
  const d = prep.eip712;
  if (!d || !d.domain || !d.message || !d.types) return "eip712 is missing domain, types or message";
  if (d.primaryType !== "TransferWithAuthorization") return `primaryType is ${d.primaryType}`;
  if (uint(d.domain.chainId) !== BigInt(x.chainId)) return `domain.chainId is ${String(d.domain.chainId)}, not ${x.chainId}`;
  if (!sameAddress(d.domain.verifyingContract, x.tokenAddress)) return "domain.verifyingContract is not the settlement token";
  if (d.domain.name !== x.tokenName || d.domain.version !== x.tokenVersion)
    return `domain is "${String(d.domain.name)}" v${String(d.domain.version)}, expected "${x.tokenName}" v${x.tokenVersion}`;
  if (!sameAddress(d.message.from, x.payer)) return "message.from is not the buyer wallet";
  if (!sameAddress(d.message.to, x.payTo)) return "message.to is not the worker (pay_to)";
  const total = uint(prep.token_total_raw);
  if (total === undefined || total === 0n) return `token_total_raw "${prep.token_total_raw}" is not a positive integer`;
  if (uint(d.message.value) !== total) return "message.value != token_total_raw";
  if (total > x.maxRaw) return `token_total_raw ${total} exceeds the cap ${x.maxRaw}`;
  const before = uint(d.message.validBefore);
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (before === undefined || before <= now) return "validBefore has already passed";
  if (before > now + 3600n) return "validBefore is more than 1h away";
  const nonce = d.message.nonce;
  if (typeof nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) return "message.nonce is not a bytes32";
  return undefined;
}
