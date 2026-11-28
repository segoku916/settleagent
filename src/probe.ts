import { loadConfig } from "./config.js";
import { HspMcpClient } from "./mcp-client.js";

/**
 * SettleAgent connectivity probe.
 *
 * Connects to the HSP Agentic Payment MCP server, prints the server info and
 * tool list, then calls get_chain_config and prints the result.
 *
 * Exit code 0 on success, 1 on any failure.
 *
 * ⚠️ Run this from an unblocked egress (Railway). This VM's egress IP is
 * Cloudflare-blocked at the MCP host (Day 1 verification, addendum 1), so a
 * 403 here says nothing about the server — it is the known IP block.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  console.log(`[probe] HSP MCP server: ${config.hspMcpUrl}`);
  console.log(`[probe] network hint:   ${config.hspMcpNetwork}`);

  const client = new HspMcpClient(config.hspMcpUrl);
  try {
    await client.connect();
    const server = client.getServerInfo();
    console.log(
      `[probe] connected. server: ${server ? `${server.name} ${server.version}` : "(unknown)"}`,
    );

    const tools = await client.listTools();
    console.log(`[probe] tools (${tools.length}):`);
    for (const tool of tools) {
      console.log(`  - ${tool.name}`);
    }

    const chainConfig = await client.getChainConfig();
    console.log("[probe] get_chain_config result:");
    console.log(JSON.stringify(chainConfig, null, 2));

    console.log("[probe] OK");
  } finally {
    await client.close().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error("[probe] FAILED:", err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
