import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { run, setTracingDisabled } from "@openai/agents";
import {
  assertMainnetPolicy,
  assertSpendCap,
  buildSicMcpEnv,
  createPosterAgent,
  createSicTools,
  parseUsdcToBaseUnits,
  redactSecrets,
  ScriptedToolModel,
} from "../src/index.ts";

setTracingDisabled(true);

const DUMMY_RPC = "http://127.0.0.1:18545";
const DUMMY_ESCROW = "0x0000000000000000000000000000000000000001";
const DUMMY_USDC = "0x0000000000000000000000000000000000000002";

describe("safety guardrails", () => {
  it("parses decimal USDC strings without floating-point drift", () => {
    assert.equal(parseUsdcToBaseUnits("1"), 1_000_000n);
    assert.equal(parseUsdcToBaseUnits("10.5"), 10_500_000n);
    assert.equal(parseUsdcToBaseUnits("0.000001"), 1n);
    assert.equal(parseUsdcToBaseUnits("24.875"), 24_875_000n);
    assert.throws(() => parseUsdcToBaseUnits("0"), /greater than zero/);
    assert.throws(() => parseUsdcToBaseUnits("-5"), /Invalid USDC/);
    assert.throws(() => parseUsdcToBaseUnits("1.1234567"), /Invalid USDC/);
  });

  it("refuses Base mainnet (8453) unless both allowMainnet and SIC_MAINNET=true are set", () => {
    const prev = process.env.SIC_MAINNET;
    try {
      delete process.env.SIC_MAINNET;
      assert.throws(() => assertMainnetPolicy(8453, false), /Refusing Base mainnet/);
      assert.throws(() => assertMainnetPolicy(8453, true), /Refusing Base mainnet/);

      process.env.SIC_MAINNET = "true";
      assert.throws(() => assertMainnetPolicy(8453, false), /Refusing Base mainnet/);
      assert.doesNotThrow(() => assertMainnetPolicy(8453, true));

      // Local Anvil & Base Sepolia always allowed
      delete process.env.SIC_MAINNET;
      assert.doesNotThrow(() => assertMainnetPolicy(31337, false));
      assert.doesNotThrow(() => assertMainnetPolicy(84532, false));
    } finally {
      if (prev === undefined) delete process.env.SIC_MAINNET;
      else process.env.SIC_MAINNET = prev;
    }
  });

  it("enforces per-task USDC spend cap", () => {
    assert.doesNotThrow(() => assertSpendCap(5_000_000n, 5));
    assert.throws(() => assertSpendCap(5_000_001n, 5), /exceeds configured safety cap/);
  });

  it("redacts private keys with or without 0x prefix", () => {
    const fakeKey = "0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000";
    const bare = fakeKey.slice(2);
    const leaked = `Error signing with ${fakeKey} (bare: ${bare})`;
    const clean = redactSecrets(leaked, [fakeKey]);
    assert.ok(!clean.includes(bare));
    assert.equal(clean, "Error signing with [redacted] (bare: [redacted])");
  });

  it("builds safe-by-default MCP stdio environment", () => {
    const env = buildSicMcpEnv({
      rpcUrl: DUMMY_RPC,
      escrowAddress: DUMMY_ESCROW,
      usdcAddress: DUMMY_USDC,
      privateKey: "0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000",
    });
    assert.equal(env.SIC_MCP_ALLOW_WRITES, "false");
    assert.equal(env.SIC_MAINNET, "false");
    assert.equal(env.SIC_MCP_MAX_TASK_USDC, "5");
    assert.equal(env.SIC_PRIVATE_KEY, undefined);
  });
});

describe("OpenAI Agents SDK tool integration", () => {
  it("exposes all 15 SIC tools", () => {
    const tools = createSicTools({
      rpcUrl: DUMMY_RPC,
      escrowAddress: DUMMY_ESCROW,
      usdcAddress: DUMMY_USDC,
    });
    assert.equal(tools.length, 15);
    const names = tools.map((t) => t.name);
    for (const expected of [
      "sic_read_config",
      "sic_list_tasks",
      "sic_read_task",
      "sic_quote_fee",
      "sic_balance",
      "sic_preview_release",
      "sic_post_task",
      "sic_post_and_assign",
      "sic_claim_task",
      "sic_assign_worker",
      "sic_submit_result",
      "sic_accept_task",
      "sic_refund_task",
      "sic_cancel_task",
      "sic_finalize_task",
    ]) {
      assert.ok(names.includes(expected), `Missing tool ${expected}`);
    }
  });

  it("executes write tools in safe dry-run mode by default via @openai/agents run()", async () => {
    const model = new ScriptedToolModel(
      [
        [
          {
            name: "sic_post_task",
            args: {
              amountUsdc: "2.5",
              deadlineSecondsFromNow: 3600,
              spec: "Dry-run test task",
            },
          },
        ],
      ],
      "Dry-run ok",
    );

    const agent = createPosterAgent({
      rpcUrl: DUMMY_RPC,
      escrowAddress: DUMMY_ESCROW,
      usdcAddress: DUMMY_USDC,
      model,
    });

    const result = await run(agent, "Post a 2.5 USDC task");
    assert.equal(result.finalOutput, "Dry-run ok");

    const outputItem = result.newItems.find((i) => i.type === "tool_call_output_item") as
      | { output?: unknown; rawItem?: { output?: { text?: string } | string } }
      | undefined;
    const rawText =
      typeof outputItem?.output === "string"
        ? outputItem.output
        : typeof outputItem?.rawItem?.output === "string"
          ? outputItem.rawItem.output
          : outputItem?.rawItem?.output?.text;
    assert.ok(rawText, "Expected tool output");
    const parsed = JSON.parse(rawText);
    assert.equal(parsed.mode, "dry-run");
    assert.equal(parsed.executed, false);
    assert.equal(parsed.action, "postTask");
    assert.equal(parsed.params.amountUsdc, "2.500000");
  });
});
