#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// Tool registrations
import { register as registerContext } from "./tools/context.js";
import { register as registerVault } from "./tools/vault.js";
import { register as registerPortfolio } from "./tools/portfolio.js";
import { register as registerDepositors } from "./tools/depositors.js";
import { register as registerActivity } from "./tools/activity.js";
import { register as registerPerformance } from "./tools/performance.js";
import { register as registerDashboard } from "./tools/dashboard.js";
import { register as registerExternalPositions } from "./tools/external-positions.js";

const server = new McpServer({
  name: "enzyme-vault",
  version: "1.0.0",
});

// ── Register All Tools ──────────────────────────────────────────────────────

registerContext(server);
registerVault(server);
registerPortfolio(server);
registerDepositors(server);
registerActivity(server);
registerPerformance(server);
registerDashboard(server);
registerExternalPositions(server);

// ── MCP Resource: Vault Overview ────────────────────────────────────────────

server.resource(
  "vault-overview",
  "enzyme://vault-overview",
  async (_uri) => ({
    contents: [
      {
        uri: "enzyme://vault-overview",
        mimeType: "text/plain",
        text: `Enzyme Vault MCP Server — Finanzgoblin Vault (FNZGB)

This MCP server provides read-only analytics for an Enzyme Finance vault
on Ethereum mainnet. All data is fetched directly from on-chain (raw RPC calls)
and public APIs (DefiLlama, The Graph subgraph). No API keys required.

Vault: 0xf8939c149de1f55472bf43db9233bb82c55477a5
Owner: finanzgoblin.eth (0xa1bfe20d842991c57fad3f03d591ce0f97d6e48f)
Created: November 6, 2022

Architecture: Open Emergence (4 layers)
  Layer 1 — Protocol Context: get_protocol_context provides callable knowledge
  Layer 2 — Data Tools: vault details, portfolio, depositors, activities, performance
  Layer 3 — Analysis: depositor profit analysis with three competing P&L framings
  Layer 4 — Cross-tool hints and next steps in every tool output

Design principles (from The Hard Theorem):
  - Teach mechanics, not conclusions
  - Every structure carries its dissolution condition
  - Maintain generative friction (competing interpretations)
  - Track emergence, not correctness
  - No single tool tells the full story — compose tools for insight

Available tools:
  get_protocol_context     — Enzyme vault mechanics (call first if unfamiliar)
  get_vault_details        — Live vault state (GAV, share price, assets)
  get_vault_portfolio      — Holdings with USD values
  get_external_positions   — External DeFi positions (vlCVX, Aave, Uniswap V3)
  get_vault_depositors     — All depositors with positions
  analyze_depositor_profit — P&L per depositor (three framings)
  get_vault_activities     — Deposit/redeem/transfer history
  get_vault_performance    — Historical returns and drawdowns
  get_youtube_dashboard    — Showcase-ready summary for content creation

Environment variables:
  ETH_RPC_URL — Custom Ethereum RPC endpoint (optional, defaults to public RPC)`,
      },
    ],
  })
);

// ── Start Server ────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Enzyme Vault MCP Server running on stdio");
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    await server.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
