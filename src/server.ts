import express from "express";
import { createPublicClient, http } from "viem";
import { hashkeyTestnet } from "viem/chains";
import { loadConfig } from "./config.js";
import { loadWallets, type AgentWallets } from "./keys.js";
import { HspMcpClient } from "./mcp-client.js";
import { runSettlement, type SettleResult } from "./settle.js";

/**
 * SettleAgent server — one-page dashboard + JSON API.
 *
 * On boot it runs a READ-ONLY probe (connect + get_chain_config) and logs the
 * result; the money flow runs on POST /api/settle (or automatically when
 * AUTO_SETTLE=1). All step logs go to stdout so the host's deploy logs carry
 * the evidence trail.
 */

const VERSION = "0.2.0";
const config = loadConfig();

let wallets: AgentWallets | undefined;
try {
  wallets = loadWallets(config);
} catch (err) {
  console.error(`[server] wallet loading failed: ${err instanceof Error ? err.message : String(err)}`);
}

const state: {
  probe: { at: string; ok: boolean; detail: unknown } | undefined;
  runs: SettleResult[];
  running: boolean;
} = { probe: undefined, runs: [], running: false };

const pub = createPublicClient({ chain: hashkeyTestnet, transport: http(config.hskRpcUrl) });
const BALANCE_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

async function usdcBalance(who: `0x${string}`): Promise<string> {
  const v = await pub.readContract({
    address: config.sandboxUsdcAddress,
    abi: BALANCE_ABI,
    functionName: "balanceOf",
    args: [who],
  });
  return v.toString();
}

async function runProbe(): Promise<void> {
  const client = new HspMcpClient(config.hspMcpUrl);
  try {
    await client.connect();
    const tools = await client.listTools();
    const cfg = await client.getChainConfig();
    state.probe = {
      at: new Date().toISOString(),
      ok: true,
      detail: { tools: tools.map((t) => t.name), networks: (cfg as { networks?: unknown }).networks },
    };
    console.log(`[probe] OK — tools: ${tools.map((t) => t.name).join(", ")}`);
  } catch (err) {
    state.probe = { at: new Date().toISOString(), ok: false, detail: String(err instanceof Error ? err.message : err) };
    console.error(`[probe] FAILED: ${state.probe.detail}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * Log this deployment's real public egress IP at boot. The HSP gateway is
 * IP-allowlisted, so the deploy logs must show which source IP our outbound
 * calls actually leave from. Best-effort only: never blocks or crashes boot.
 */
async function logEgressIp(): Promise<void> {
  try {
    const res = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`trace HTTP ${res.status}`);
    const body = await res.text();
    const ip = body
      .split("\n")
      .find((line) => line.startsWith("ip="))
      ?.slice("ip=".length)
      .trim();
    if (!ip) throw new Error("trace response had no ip= line");
    console.log(`[egress] public ip: ${ip}`);
    return;
  } catch (err) {
    console.error(
      `[egress] cloudflare trace failed (${err instanceof Error ? err.message : String(err)}); trying ipify`,
    );
  }
  try {
    const res = await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`ipify HTTP ${res.status}`);
    const ip = (await res.text()).trim();
    if (!ip) throw new Error("ipify returned an empty body");
    console.log(`[egress] public ip: ${ip}`);
  } catch (err) {
    console.error(`[egress] FAILED to determine public ip: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function doSettle(amountUsd?: string): Promise<SettleResult> {
  if (!wallets) throw new Error("Wallets not loaded (missing keys)");
  if (state.running) throw new Error("A settlement is already running");
  state.running = true;
  try {
    const r = await runSettlement({ config, buyer: wallets.buyer, worker: wallets.worker, amountUsd });
    state.runs.unshift(r);
    return r;
  } finally {
    state.running = false;
  }
}

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({
    name: "settleagent",
    version: VERSION,
    mcp: state.probe ? (state.probe.ok ? "connected" : "blocked") : "unknown",
    buyer: wallets?.buyer.address,
    worker: wallets?.worker.address,
    runs: state.runs.length,
  });
});

app.get("/api/status", async (_req, res) => {
  let balances: unknown;
  if (wallets) {
    try {
      balances = {
        buyerUsdcRaw: await usdcBalance(wallets.buyer.address),
        workerUsdcRaw: await usdcBalance(wallets.worker.address),
      };
    } catch (err) {
      balances = { error: String(err) };
    }
  }
  res.json({ version: VERSION, probe: state.probe, balances, running: state.running, runs: state.runs });
});

app.post("/api/probe", async (_req, res) => {
  await runProbe();
  res.json(state.probe);
});

app.post("/api/settle", async (req, res) => {
  try {
    const amount = typeof req.body?.amountUsd === "string" ? req.body.amountUsd : undefined;
    const r = await doSettle(amount);
    res.json(r);
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get("/", (_req, res) => {
  const last = state.runs[0];
  const rows = state.runs
    .map(
      (r) => `<tr>
        <td>${r.startedAt}</td><td>${r.amountUsd} USD</td>
        <td>${r.paymentRequestId ?? "—"}</td>
        <td>${r.finalStatus ?? (r.error ? "error" : "…")}</td>
        <td>${r.txHash ? `<a href="${r.explorerUrl}">${r.txHash.slice(0, 18)}…</a>` : "—"}</td>
        <td>${r.ok ? "✅ settled" : "—"}</td></tr>`,
    )
    .join("");
  res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>SettleAgent — HSP A2A Settlement</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:880px;margin:2rem auto;padding:0 1rem;background:#0b1020;color:#e6e9f5}
a{color:#7dd3fc}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #26304d;padding:.4rem .5rem;text-align:left;font-size:.9rem}
button{background:#2563eb;color:#fff;border:0;padding:.6rem 1.2rem;border-radius:.5rem;cursor:pointer;font-size:1rem}
.card{background:#131a30;border:1px solid #26304d;border-radius:.75rem;padding:1rem 1.25rem;margin:1rem 0}
code{color:#a5f3fc}</style></head>
<body>
<h1>🤝 SettleAgent</h1>
<p>Pay-per-task <b>agent-to-agent settlement</b> on HSK Chain testnet (chain 133) via the
<b>HSP Agentic Payment</b> MCP gateway. A buyer agent hires a worker agent; on delivery the buyer
pays sandbox USDC through HSP (EIP-3009 <i>TransferWithAuthorization</i>, signed locally, broadcast by the gateway).</p>
<div class="card">
<p><b>MCP gateway:</b> ${state.probe ? (state.probe.ok ? "✅ connected" : "❌ blocked") : "… probing"} ·
<b>Buyer:</b> <code>${wallets?.buyer.address ?? "—"}</code> ·
<b>Worker (payee):</b> <code>${wallets?.worker.address ?? "—"}</code></p>
<button onclick="fetch('/api/settle',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(()=>location.reload())">▶ Run one settlement (0.10 USD)</button>
</div>
<h2>Settlements</h2>
<table><tr><th>Started</th><th>Amount</th><th>Payment request</th><th>Status</th><th>Tx</th><th></th></tr>
${rows || '<tr><td colspan="6">No settlements yet this boot.</td></tr>'}</table>
${last?.error ? `<div class="card">Last run note: ${last.error}</div>` : ""}
<p style="color:#8b94b8;font-size:.85rem">HSK Chain Horizon Hackathon — Track 2: Agent Payments &amp; A2A Settlement (HSP). Testnet only; no real funds.</p>
</body></html>`);
});

app.listen(config.port, () => {
  console.log(`[server] SettleAgent v${VERSION} listening on :${config.port}`);
  console.log(`[server] buyer=${wallets?.buyer.address ?? "n/a"} worker=${wallets?.worker.address ?? "n/a"}`);
  void logEgressIp();
  void runProbe().then(async () => {
    if (process.env.AUTO_SETTLE === "1") {
      console.log("[server] AUTO_SETTLE=1 — running one settlement");
      try {
        await doSettle();
      } catch (err) {
        console.error(`[server] auto-settle failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
});
