import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * Thin wrapper around the HSP Agentic Payment MCP server
 * (https://mcp-qa.hashkeymerchant.com/, Streamable HTTP, no credentials).
 *
 * Verified tool surface (Day 1): get_chain_config, create_order, get_order,
 * prepare_payment, finalize_payment, submit_payment, query_payment (+1 more).
 *
 * NOTE: this VM's egress IP is Cloudflare-blocked at the MCP host (verified
 * with curl and with this SDK). Run anything that connects — starting with
 * src/probe.ts — from an unblocked egress (Railway).
 */

/** Loose shape of the get_chain_config result; the gateway is the source of truth. */
export interface HspChainConfig {
  chains?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export class HspMcpClient {
  private readonly client: Client;
  private connected = false;

  constructor(
    private readonly serverUrl: string,
    clientInfo: { name: string; version: string } = {
      name: "settleagent",
      version: "0.1.0",
    },
  ) {
    this.client = new Client(clientInfo, { capabilities: {} });
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const transport = new StreamableHTTPClientTransport(new URL(this.serverUrl));
    await this.client.connect(transport);
    this.connected = true;
  }

  /** Server implementation info reported during initialize (name/version). */
  getServerInfo(): { name: string; version: string } | undefined {
    return this.client.getServerVersion();
  }

  async listTools(): Promise<Tool[]> {
    this.assertConnected();
    const result = await this.client.listTools();
    return result.tools;
  }

  /**
   * Call an MCP tool. Returns the parsed JSON payload when the tool answers
   * with a JSON text block (the HSP tools do), otherwise the raw result.
   * Throws on MCP-level errors and on tool results flagged isError.
   */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    this.assertConnected();
    const result = await this.client.callTool({ name, arguments: args });
    if (result.isError) {
      throw new Error(
        `HSP tool "${name}" returned an error: ${extractText(result.content) ?? "(no detail)"}`,
      );
    }
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = extractText(result.content);
    if (text === undefined) return result;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  /** Typed convenience wrapper for the gateway's chain/token configuration. */
  async getChainConfig(): Promise<HspChainConfig> {
    const raw = await this.callTool("get_chain_config", {});
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`Unexpected get_chain_config result: ${JSON.stringify(raw)}`);
    }
    return raw as HspChainConfig;
  }

  async close(): Promise<void> {
    if (!this.connected) return;
    await this.client.close();
    this.connected = false;
  }

  private assertConnected(): void {
    if (!this.connected) {
      throw new Error("HspMcpClient: call connect() first");
    }
  }
}

function extractText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      return (block as { text: string }).text;
    }
  }
  return undefined;
}
