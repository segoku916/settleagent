# SettleAgent

**Pay-per-task settlement between AI agents, on HSK Chain testnet, via HSP.**

Built for the **HSK Chain Horizon Hackathon — Track 2: Agent Payments & A2A
Settlement (HSP)**. Deadline: Thu 3 Dec 2026, 11:00 WIB.

## What it is

A buyer agent hires a worker agent for one small digital task. When the worker
delivers, the buyer agent pays through **HSP Agentic Payment** — HashKey's
hosted MCP server — and both sides get a settlement receipt anchored on
**HSK Chain testnet (chain 133)**.

Scope discipline: ONE task type, TWO agents, ONE payment flow, ONE dashboard
page.

## Flow

```
post task → worker delivers → buyer agent settles via HSP → receipt

HSP call sequence (all through the MCP server, no credentials):
  get_chain_config            → chains/tokens the gateway supports
  create_order                → one-time Cart Mandate naming the worker as payee
  prepare_payment             → EIP-712 typed data (TransferWithAuthorization, EIP-3009)
  [buyer wallet signs locally — the key never leaves this process]
  finalize_payment            → hand the signed mandate to HSP
  submit_payment              → gateway broadcasts the transfer on chain 133
  query_payment (poll ~15 s)  → payment-safe / payment-finalized / payment-failed
```

Settlement token: sandbox USDC `0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6`
(EIP-3009, 6 decimals) on HSK testnet. Explorer:
https://testnet-explorer.hskchain.net

## Architecture

- `src/config.ts` — env-driven config (MCP URL, RPC, chain, token, keys file).
- `src/mcp-client.ts` — thin wrapper over `@modelcontextprotocol/sdk`
  (Streamable HTTP): `listTools()`, `callTool()`, typed `getChainConfig()`.
- `src/probe.ts` — connectivity probe (see below).
- Day 2: task store (SQLite), agent runner, Express API + one-page dashboard.
- Wallets: two fresh testnet keypairs (buyer + worker) in
  `../keys/testnet-wallets.json` (mode 600, never committed).

## Run the probe

```bash
npm install
npm run probe        # tsx src/probe.ts
# or, after npm run build:
npm start            # node dist/probe.js
```

The probe connects to the MCP server, prints server info + the tool list,
calls `get_chain_config`, and exits 0 on success.

> ⚠️ **Egress warning:** the build VM's egress IP is Cloudflare-blocked at
> `mcp-qa.hashkeymerchant.com` (verified Day 1 with curl *and* the official
> SDK — it is an IP-level block, not a client problem). Run the probe from an
> unblocked egress (Railway). A 403 from the build VM is expected and says
> nothing about the server.

## Configuration

See `.env.example` — every variable is documented there. Defaults target HSK
testnet and need no credentials.

## Status checklist

- [x] Day 1 verification — **Track 2 GO** (MCP flow, testnet, sandbox USDC all verified)
- [x] Project scaffold + MCP client wrapper + probe
- [x] Buyer/worker testnet keypairs generated (addresses in the build log)
- [ ] Probe passes from Railway egress (Day 2, first step)
- [ ] Faucet: 1 HSK gas to each wallet (https://hashkeychain.net/faucet)
- [ ] Sandbox USDC into the buyer wallet (known bottleneck — resolve early)
- [ ] Full settlement loop on testnet (task → delivery → payment → receipt)
- [ ] Dashboard page with settlement log + explorer links
- [ ] Safety pass: verify `prepare_payment` typed data before signing (chain,
      token, exact amount, payee, ≤1 h validity) + per-tx spend cap
- [ ] README final, demo video (≤3 min), DoraHacks submission (needs Variou's go)
