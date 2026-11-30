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
- `src/keys.ts` — wallet loading from env vars (`BUYER_PRIVATE_KEY` /
  `WORKER_PRIVATE_KEY`) or the local keys file. Keys are never logged.
- `src/settle.ts` — the settlement engine: the full HSP flow with a balance
  pre-check, pre-signing verification of the gateway's EIP-712 typed data
  (chain, token, from/to, exact `token_total_raw`, price+10% cap, ≤1 h
  validity), local signing, polling, and an independent on-chain confirmation
  (worker USDC balance delta via public RPC). Every step is logged as a
  `[settle]` line, so host deploy logs carry the evidence trail.
- `src/server.ts` — Express server: one-page dashboard, `GET /health`,
  `GET /api/status`, `POST /api/probe`, `POST /api/settle`. Runs a read-only
  probe on boot; with `AUTO_SETTLE=1` it also executes one settlement.
- `src/settle-cli.ts` — one-shot settlement runner (prints the result JSON).
- `src/probe.ts` — connectivity probe (see below).
- Wallets: two testnet keypairs (buyer `0xb216470F29a3c924245b38531BeF7Ae6Cfdaa6e7`,
  worker `0xCD8a084F4D99BDC85E078887F9abd601c7b99835`). Private keys live only
  in the local keys file (mode 600) or the host's secret store — never in git.

## Run it

```bash
npm install
npm run build
npm start            # dashboard + API on :8787 (PORT env respected)
npm run probe        # connectivity probe only (tsx src/probe.ts)
npm run settle       # one-shot: execute ONE full settlement, print result JSON
```

> ⚠️ **Egress warning:** the HSP QA MCP host is IP-allowlisted per team. Our
> allowlisted egress is the Railway deployment (152.55.180.45, ✅ confirmed
> 30 Nov 2026). The build VM's traffic egresses over an IPv6 proxy address
> that is not on the allowlist, so a 403 from the VM is expected and says
> nothing about the server — run anything MCP-facing from Railway.

## Configuration

See `.env.example` — every variable is documented there. Defaults target HSK
testnet and need no credentials.

## Status checklist

- [x] Day 1 verification — **Track 2 GO** (MCP flow, testnet, sandbox USDC all verified)
- [x] Project scaffold + MCP client wrapper + probe
- [x] Buyer/worker testnet keypairs generated
- [x] QA IP allowlist granted for the Railway egress (✅, 30 Nov 2026)
- [x] Full settlement engine (order → prepare → verify → sign → finalize →
      submit → poll) + dashboard page with settlement log and explorer links
- [x] Safety pass: typed-data verification before signing + spend cap +
      buyer-balance pre-check (stops cleanly instead of signing a doomed payment)
- [x] Faucet: HSK gas to both wallets (done during Track 1)
- [ ] Sandbox USDC into the buyer wallet (faucet https://hashkeychain.net/faucet —
      the one remaining input for a live settled payment)
- [ ] First live settled payment on QA + demo video + DoraHacks submission
