#!/usr/bin/env tsx
/**
 * Two-agent SIC USDC escrow lifecycle demo using the OpenAI Agents SDK (@openai/agents).
 *
 * Modes:
 *   --dry-run (default): safe preview, sends zero transactions.
 *   --execute: executes against local Anvil (or Base Sepolia) using SIC_RPC_URL,
 *              SIC_ESCROW_ADDRESS, SIC_USDC_ADDRESS, SIC_POSTER_PRIVATE_KEY,
 *              and SIC_WORKER_PRIVATE_KEY. Refuses Base mainnet unless SIC_MAINNET=true.
 */
import { run, setTracingDisabled } from "@openai/agents";
import { createPosterAgent, createWorkerAgent, ScriptedToolModel } from "../src/agents.ts";
import { createSicMcpServer } from "../src/mcp.ts";
import { parseEnvFlag } from "../src/safety.ts";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Disable remote OpenAI trace exports for local/offline runs
setTracingDisabled(true);

const executeMode = process.argv.includes("--execute");

// Public Foundry Anvil default accounts (#3 Poster, #4 Worker, #1 Treasury).
// These are well-known test keys from the Foundry book with zero real value,
// used ONLY when running against local Anvil.
const ANVIL_POSTER_KEY =
  process.env.SIC_POSTER_PRIVATE_KEY ??
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const ANVIL_WORKER_KEY =
  process.env.SIC_WORKER_PRIVATE_KEY ??
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a";
const ANVIL_TREASURY_ADDRESS =
  process.env.SIC_TREASURY_ADDRESS ?? "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const rpcUrl = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
const escrowAddress =
  process.env.SIC_ESCROW_ADDRESS ?? "0x0000000000000000000000000000000000000001";
const usdcAddress =
  process.env.SIC_USDC_ADDRESS ?? "0x0000000000000000000000000000000000000002";

const posterAddress = privateKeyToAccount(ANVIL_POSTER_KEY as Hex).address;
const workerAddress = privateKeyToAccount(ANVIL_WORKER_KEY as Hex).address;

function printToolOutputs(label: string, items: readonly unknown[]) {
  console.log(`\n=== ${label} ===`);
  for (const item of items as Array<{ type?: string; output?: unknown; rawItem?: { name?: string; output?: { text?: string } | string } }>) {
    if (item.type === "tool_call_output_item") {
      const name = item.rawItem?.name ?? "tool";
      const out =
        typeof item.output === "string"
          ? item.output
          : typeof item.rawItem?.output === "string"
            ? item.rawItem.output
            : item.rawItem?.output?.text ?? JSON.stringify(item.output);
      console.log(`[${name}] ${out}`);
    }
  }
}

async function runDryRun() {
  console.log("SIC x OpenAI Agents SDK Demo — DRY-RUN MODE (default, sends no transactions)");
  console.log("Pass --execute (or run ./scripts/run-demo.sh --execute) to execute against local Anvil.\n");

  const posterModel = new ScriptedToolModel(
    [
      [
        {
          name: "sic_post_task",
          args: {
            amountUsdc: "10",
            deadlineSecondsFromNow: 3600,
            spec: "Summarize Base L2 gas trends for Q4 2026 in 3 bullet points.",
          },
        },
      ],
    ],
    "Dry-run complete: sic_post_task returned a preview without sending any transaction.",
  );

  const poster = createPosterAgent({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    allowWrites: false,
    maxTaskUsdc: 25,
    model: posterModel,
  });

  const result = await run(poster, "Post a 10 USDC task in dry-run mode.");
  printToolOutputs("Poster Agent (Dry-Run)", result.newItems);
  console.log("\nFinal output:", result.finalOutput);
}

async function runExecute() {
  if (!process.env.SIC_ESCROW_ADDRESS || !process.env.SIC_USDC_ADDRESS) {
    throw new Error(
      "SIC_ESCROW_ADDRESS and SIC_USDC_ADDRESS are required for --execute. Use ./scripts/run-demo.sh --execute to start Anvil and deploy automatically.",
    );
  }

  console.log("=================================================================");
  console.log("SIC x OpenAI Agents SDK — Live Two-Agent Escrow Demo (Local Anvil)");
  console.log("=================================================================");
  console.log(`RPC:      ${rpcUrl}`);
  console.log(`Escrow:   ${escrowAddress}`);
  console.log(`USDC:     ${usdcAddress}`);
  console.log(`Poster:   ${posterAddress}`);
  console.log(`Worker:   ${workerAddress}`);
  console.log(`Treasury: ${ANVIL_TREASURY_ADDRESS}`);

  const allowMainnet = parseEnvFlag("SIC_MAINNET");
  const taskAmountUsdc = "10";
  const taskSpec = "Audit the SIC OpenAI Agents SDK integration README and verify safety defaults.";
  const taskDeliverable = "Verified: read-only default, Base mainnet opt-in guard, spend cap, and key redaction all pass.";

  // Step 1: Poster Agent inspects config, quotes 0.50% fee, checks balances, and posts a 10 USDC task
  const posterStep1Model = new ScriptedToolModel(
    [
      [{ name: "sic_read_config", args: {} }],
      [{ name: "sic_quote_fee", args: { amountUsdc: taskAmountUsdc } }],
      [
        { name: "sic_balance", args: { address: posterAddress } },
        { name: "sic_balance", args: { address: workerAddress } },
      ],
      [
        {
          name: "sic_post_task",
          args: {
            amountUsdc: taskAmountUsdc,
            deadlineSecondsFromNow: 3600,
            spec: taskSpec,
          },
        },
      ],
    ],
    "Poster Agent inspected escrow config, quoted fee, and posted Task #1 for 10 USDC.",
  );

  const posterAgent1 = createPosterAgent({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    privateKey: ANVIL_POSTER_KEY,
    allowWrites: true,
    allowMainnet,
    maxTaskUsdc: 25,
    model: posterStep1Model,
  });

  const step1 = await run(posterAgent1, "Inspect SIC escrow config, quote fee for 10 USDC, check balances, and post the task.");
  printToolOutputs("Step 1 — Poster Agent posts 10 USDC task", step1.newItems);

  // Step 2: Worker Agent lists open tasks, claims Task #1, and submits the deliverable
  const workerModel = new ScriptedToolModel(
    [
      [{ name: "sic_list_tasks", args: { statusName: "Open" } }],
      [{ name: "sic_claim_task", args: { taskId: "1" } }],
      [{ name: "sic_submit_result", args: { taskId: "1", result: taskDeliverable } }],
    ],
    "Worker Agent listed open tasks, claimed Task #1, and submitted the result hash on-chain.",
  );

  const workerAgent = createWorkerAgent({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    privateKey: ANVIL_WORKER_KEY,
    allowWrites: true,
    allowMainnet,
    maxTaskUsdc: 25,
    model: workerModel,
  });

  const step2 = await run(workerAgent, "Find open SIC tasks, claim Task #1, and submit the deliverable.");
  printToolOutputs("Step 2 — Worker Agent claims Task #1 & submits deliverable", step2.newItems);

  // Step 3: Poster Agent reads Task #1, previews payout split, accepts Task #1, and verifies final USDC balances
  const posterStep3Model = new ScriptedToolModel(
    [
      [{ name: "sic_read_task", args: { taskId: "1" } }],
      [{ name: "sic_preview_release", args: { taskId: "1" } }],
      [{ name: "sic_accept_task", args: { taskId: "1" } }],
      [
        { name: "sic_read_task", args: { taskId: "1" } },
        { name: "sic_balance", args: { address: posterAddress } },
        { name: "sic_balance", args: { address: workerAddress } },
        { name: "sic_balance", args: { address: ANVIL_TREASURY_ADDRESS } },
        { name: "sic_balance", args: { address: escrowAddress } },
      ],
    ],
    "Poster Agent accepted Task #1. Worker paid 9.95 USDC, Treasury received 0.05 USDC (0.50% fee), Escrow holds 0 USDC.",
  );

  const posterAgent3 = createPosterAgent({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    privateKey: ANVIL_POSTER_KEY,
    allowWrites: true,
    allowMainnet,
    maxTaskUsdc: 25,
    model: posterStep3Model,
  });

  const step3 = await run(posterAgent3, "Inspect Task #1, preview release, accept it, and verify final USDC balances.");
  printToolOutputs("Step 3 — Poster Agent accepts Task #1 & verifies USDC settlement", step3.newItems);

  // Step 4: Bonus verification — connect OpenAI Agents SDK MCPServerStdio directly to sic-escrow-mcp (read-only)
  const cacheDir = mkdtempSync(join(tmpdir(), "sic-mcp-cache-"));
  const mcpServer = createSicMcpServer({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    allowWrites: false,
    allowMainnet,
    npmCacheDir: cacheDir,
    command: "node",
    args: ["./node_modules/sic-escrow-mcp/dist/mcp.js"],
  });

  try {
    await mcpServer.connect();
    const mcpTools = await mcpServer.listTools();
    const readRes = await mcpServer.callTool("sic_read_task", { taskId: "1" });
    console.log("\n=== Step 4 — OpenAI Agents SDK MCPServerStdio (sic-escrow-mcp, read-only) ===");
    console.log(`Connected to sic-escrow-mcp stdio server (${mcpTools.length} tools exposed).`);
    console.log("MCP sic_read_task(1):", JSON.stringify(readRes));
  } finally {
    await mcpServer.close().catch(() => {});
    rmSync(cacheDir, { recursive: true, force: true });
  }

  console.log("\nDemo finished cleanly.");
}

if (executeMode) {
  await runExecute();
} else {
  await runDryRun();
}
