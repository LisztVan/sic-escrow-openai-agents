import { tool } from "@openai/agents";
import {
  asAddress,
  createSicClient,
  createSicReader,
  formatUnitsExact,
  hashPayload,
  type SicClient,
  type SicReader,
  type TaskView,
} from "sic-escrow-mcp";
import { z } from "zod";
import {
  assertMainnetPolicy,
  assertSpendCap,
  DEFAULT_MAX_TASK_USDC,
  parseEnvFlag,
  parseUsdcToBaseUnits,
  redactSecrets,
  toJsonSafe,
  USDC_DECIMALS,
} from "./safety.js";

export interface SicToolsOptions {
  /** JSON-RPC URL (local Anvil or Base Sepolia by default). */
  rpcUrl: string;
  /** SICEscrow contract address. */
  escrowAddress: string;
  /** USDC ERC-20 token address. */
  usdcAddress: string;
  /** Optional 0x-prefixed 32-byte private key. Only used when allowWrites is true. */
  privateKey?: string;
  /**
   * Explicit opt-in for on-chain write transactions.
   * Defaults to false (safe dry-run mode: write tools return a preview and send no transactions).
   */
  allowWrites?: boolean;
  /**
   * Explicit opt-in for Base mainnet (chain id 8453).
   * Mainnet is still refused unless process.env.SIC_MAINNET=true is also set.
   */
  allowMainnet?: boolean;
  /** Per-task USDC spend limit enforced before posting tasks. Defaults to 5 USDC. */
  maxTaskUsdc?: number;
}

function formatTask(task: TaskView) {
  return {
    id: task.id.toString(),
    poster: task.poster,
    worker: task.worker,
    amountBaseUnits: task.amount.toString(),
    amountUsdc: formatUnitsExact(task.amount, USDC_DECIMALS),
    deadline: task.deadline.toString(),
    postedAt: task.postedAt.toString(),
    submittedAt: task.submittedAt.toString(),
    feeBpsSnapshot: task.feeBpsSnapshot,
    status: task.status,
    statusName: task.statusName,
    specHash: task.specHash,
    resultHash: task.resultHash,
    disputeReasonHash: task.disputeReasonHash,
  };
}

/**
 * Creates a full suite of OpenAI Agents SDK function tools backed by `sic-escrow-mcp`.
 *
 * Safe by default:
 * - Read tools are always enabled.
 * - Write tools operate in dry-run mode unless `allowWrites: true` (or `SIC_ALLOW_WRITES=true`).
 * - Base mainnet (8453) is refused unless `allowMainnet: true` AND `SIC_MAINNET=true`.
 * - Private keys are redacted from all returned strings and errors.
 */
export function createSicTools(options: SicToolsOptions) {
  const allowWrites = options.allowWrites ?? parseEnvFlag("SIC_ALLOW_WRITES");
  const allowMainnet = options.allowMainnet ?? false;
  const maxTaskUsdc = options.maxTaskUsdc ?? DEFAULT_MAX_TASK_USDC;
  const secrets = [options.privateKey];

  let readerPromise: Promise<SicReader> | null = null;
  let clientPromise: Promise<SicClient> | null = null;

  async function getReader(): Promise<SicReader> {
    if (!readerPromise) {
      readerPromise = (async () => {
        const reader = await createSicReader({
          rpcUrl: options.rpcUrl,
          escrow: asAddress(options.escrowAddress, "escrowAddress"),
          usdc: asAddress(options.usdcAddress, "usdcAddress"),
        });
        assertMainnetPolicy(reader.chainId, allowMainnet);
        return reader;
      })();
    }
    return readerPromise;
  }

  async function getClient(): Promise<SicClient> {
    if (!options.privateKey) {
      throw new Error("A privateKey is required when allowWrites is enabled.");
    }
    if (!clientPromise) {
      clientPromise = (async () => {
        const client = await createSicClient({
          rpcUrl: options.rpcUrl,
          escrow: asAddress(options.escrowAddress, "escrowAddress"),
          usdc: asAddress(options.usdcAddress, "usdcAddress"),
          privateKey: options.privateKey!,
        });
        assertMainnetPolicy(client.chainId, allowMainnet);
        return client;
      })();
    }
    return clientPromise;
  }

  function dryRunResponse(action: string, params: Record<string, unknown>) {
    return toJsonSafe(
      {
        mode: "dry-run",
        executed: false,
        action,
        params,
        note: "Writes are disabled by default. Pass allowWrites: true (or set SIC_ALLOW_WRITES=true) to execute on-chain.",
      },
      secrets,
    );
  }

  async function safeRun(fn: () => Promise<unknown>): Promise<string> {
    try {
      const result = await fn();
      return toJsonSafe(result, secrets);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return toJsonSafe({ error: redactSecrets(msg, secrets) }, secrets);
    }
  }

  const sicReadConfig = tool({
    name: "sic_read_config",
    description: "Read the SIC escrow contract configuration, protocol fee, USDC caps, and total escrowed balance.",
    parameters: z.object({}),
    execute: async () =>
      safeRun(async () => {
        const reader = await getReader();
        const cfg = await reader.readConfig();
        return {
          chainId: cfg.chainId,
          version: cfg.version,
          escrow: cfg.escrow,
          usdc: cfg.usdc,
          feeRecipient: cfg.feeRecipient,
          arbiter: cfg.arbiter,
          feeBps: cfg.feeBps,
          maxFeeBps: cfg.maxFeeBps,
          reviewWindowSeconds: cfg.reviewWindow.toString(),
          newTasksPaused: cfg.newTasksPaused,
          nextTaskId: cfg.nextTaskId.toString(),
          totalEscrowedUsdc: formatUnitsExact(cfg.totalEscrowed, USDC_DECIMALS),
          maxTaskAmountUsdc: formatUnitsExact(cfg.maxTaskAmount, USDC_DECIMALS),
          maxTotalEscrowedUsdc: formatUnitsExact(cfg.maxTotalEscrowed, USDC_DECIMALS),
          mainnetEnabled: cfg.mainnetEnabled,
        };
      }),
  });

  const sicListTasks = tool({
    name: "sic_list_tasks",
    description: "List all tasks on the SIC escrow contract, optionally filtered by statusName (e.g. Open, Assigned, Submitted, Accepted).",
    parameters: z.object({
      statusName: z.string().nullable().describe("Optional status filter such as Open, Assigned, Submitted, Accepted, or null for all tasks."),
    }),
    execute: async ({ statusName }) =>
      safeRun(async () => {
        const reader = await getReader();
        const tasks = await reader.listTasks();
        const filtered = statusName
          ? tasks.filter((t) => t.statusName.toLowerCase() === statusName.toLowerCase())
          : tasks;
        return {
          count: filtered.length,
          tasks: filtered.map(formatTask),
        };
      }),
  });

  const sicReadTask = tool({
    name: "sic_read_task",
    description: "Read full details of a single SIC escrow task by its numeric taskId.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID (e.g. '1')."),
    }),
    execute: async ({ taskId }) =>
      safeRun(async () => {
        const reader = await getReader();
        const task = await reader.readTask(BigInt(taskId));
        return formatTask(task);
      }),
  });

  const sicQuoteFee = tool({
    name: "sic_quote_fee",
    description: "Quote the SIC protocol fee and net worker payout for a given USDC task amount.",
    parameters: z.object({
      amountUsdc: z.string().describe("Task amount in USDC (e.g. '10' or '2.5')."),
    }),
    execute: async ({ amountUsdc }) =>
      safeRun(async () => {
        const reader = await getReader();
        const baseUnits = parseUsdcToBaseUnits(amountUsdc);
        const quote = await reader.quoteFee(baseUnits);
        return {
          amountUsdc: formatUnitsExact(baseUnits, USDC_DECIMALS),
          feeUsdc: formatUnitsExact(quote.fee, USDC_DECIMALS),
          workerNetUsdc: formatUnitsExact(quote.workerNet, USDC_DECIMALS),
        };
      }),
  });

  const sicBalance = tool({
    name: "sic_balance",
    description: "Check the USDC balance and SIC escrow allowance for an EVM address.",
    parameters: z.object({
      address: z.string().describe("0x EVM address to inspect."),
    }),
    execute: async ({ address }) =>
      safeRun(async () => {
        const reader = await getReader();
        const addr = asAddress(address, "address");
        const [balance, allowance, symbol] = await Promise.all([
          reader.balanceOf(addr),
          reader.allowanceOf(addr),
          reader.symbol(),
        ]);
        return {
          address: addr,
          symbol,
          balanceUsdc: formatUnitsExact(balance, USDC_DECIMALS),
          allowanceUsdc: formatUnitsExact(allowance, USDC_DECIMALS),
        };
      }),
  });

  const sicPreviewRelease = tool({
    name: "sic_preview_release",
    description: "Preview the worker net payout, protocol fee, and poster refund for a task if accepted.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID."),
    }),
    execute: async ({ taskId }) =>
      safeRun(async () => {
        const reader = await getReader();
        const preview = await reader.previewRelease(BigInt(taskId));
        return {
          taskId,
          workerNetUsdc: formatUnitsExact(preview.workerNet, USDC_DECIMALS),
          feeUsdc: formatUnitsExact(preview.fee, USDC_DECIMALS),
          posterRefundUsdc: formatUnitsExact(preview.posterRefund, USDC_DECIMALS),
        };
      }),
  });

  const sicPostTask = tool({
    name: "sic_post_task",
    description: "Post a new open USDC task to the SIC escrow (locks USDC from the poster wallet). Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      amountUsdc: z.string().describe("Task reward in USDC (e.g. '10')."),
      deadlineSecondsFromNow: z.number().int().positive().describe("Deadline offset in seconds from now (e.g. 3600)."),
      spec: z.string().min(1).describe("Task specification text (hashed on-chain with keccak256) or 0x bytes32 hash."),
    }),
    execute: async ({ amountUsdc, deadlineSecondsFromNow, spec }) =>
      safeRun(async () => {
        const amountBaseUnits = parseUsdcToBaseUnits(amountUsdc);
        assertSpendCap(amountBaseUnits, maxTaskUsdc);
        const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSecondsFromNow);
        const specHash = hashPayload(spec);
        if (!allowWrites) {
          return JSON.parse(
            dryRunResponse("postTask", {
              amountUsdc: formatUnitsExact(amountBaseUnits, USDC_DECIMALS),
              deadline: deadline.toString(),
              specHash,
            }),
          );
        }
        const client = await getClient();
        const res = await client.postTask(amountBaseUnits, deadline, spec);
        return {
          mode: "executed",
          executed: true,
          taskId: res.taskId.toString(),
          txHash: res.hash,
          poster: client.account,
          amountUsdc: formatUnitsExact(amountBaseUnits, USDC_DECIMALS),
          deadline: deadline.toString(),
          specHash,
        };
      }),
  });

  const sicPostAndAssign = tool({
    name: "sic_post_and_assign",
    description: "Post a new USDC task and immediately assign a specific worker address. Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      amountUsdc: z.string().describe("Task reward in USDC."),
      deadlineSecondsFromNow: z.number().int().positive().describe("Deadline offset in seconds from now."),
      spec: z.string().min(1).describe("Task specification text or 0x bytes32 hash."),
      workerAddress: z.string().describe("0x EVM address of the assigned worker."),
    }),
    execute: async ({ amountUsdc, deadlineSecondsFromNow, spec, workerAddress }) =>
      safeRun(async () => {
        const amountBaseUnits = parseUsdcToBaseUnits(amountUsdc);
        assertSpendCap(amountBaseUnits, maxTaskUsdc);
        const worker = asAddress(workerAddress, "workerAddress");
        const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSecondsFromNow);
        const specHash = hashPayload(spec);
        if (!allowWrites) {
          return JSON.parse(
            dryRunResponse("postAndAssign", {
              amountUsdc: formatUnitsExact(amountBaseUnits, USDC_DECIMALS),
              deadline: deadline.toString(),
              worker,
              specHash,
            }),
          );
        }
        const client = await getClient();
        const res = await client.postAndAssign(amountBaseUnits, deadline, spec, worker);
        return {
          mode: "executed",
          executed: true,
          taskId: res.taskId.toString(),
          txHash: res.hash,
          poster: client.account,
          worker,
          amountUsdc: formatUnitsExact(amountBaseUnits, USDC_DECIMALS),
          deadline: deadline.toString(),
          specHash,
        };
      }),
  });

  const sicClaimTask = tool({
    name: "sic_claim_task",
    description: "Claim an open SIC escrow task as the worker wallet. Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID to claim."),
    }),
    execute: async ({ taskId }) =>
      safeRun(async () => {
        if (!allowWrites) {
          return JSON.parse(dryRunResponse("claimTask", { taskId }));
        }
        const client = await getClient();
        const res = await client.claimTask(BigInt(taskId));
        return { mode: "executed", executed: true, taskId, worker: client.account, txHash: res.hash };
      }),
  });

  const sicAssignWorker = tool({
    name: "sic_assign_worker",
    description: "Assign a worker address to an open task as the poster. Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID."),
      workerAddress: z.string().describe("0x EVM address of the worker."),
    }),
    execute: async ({ taskId, workerAddress }) =>
      safeRun(async () => {
        const worker = asAddress(workerAddress, "workerAddress");
        if (!allowWrites) {
          return JSON.parse(dryRunResponse("assignWorker", { taskId, worker }));
        }
        const client = await getClient();
        const res = await client.assignWorker(BigInt(taskId), worker);
        return { mode: "executed", executed: true, taskId, worker, txHash: res.hash };
      }),
  });

  const sicSubmitResult = tool({
    name: "sic_submit_result",
    description: "Submit a deliverable/result string for an assigned task (hashed on-chain with keccak256). Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID."),
      result: z.string().min(1).describe("Result payload text or 0x bytes32 hash."),
    }),
    execute: async ({ taskId, result }) =>
      safeRun(async () => {
        const resultHash = hashPayload(result);
        if (!allowWrites) {
          return JSON.parse(dryRunResponse("submitResult", { taskId, resultHash }));
        }
        const client = await getClient();
        const res = await client.submitResult(BigInt(taskId), result);
        return { mode: "executed", executed: true, taskId, worker: client.account, resultHash, txHash: res.hash };
      }),
  });

  const sicAcceptTask = tool({
    name: "sic_accept_task",
    description: "Accept a submitted task result as the poster, releasing USDC to the worker minus protocol fee. Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID to accept."),
    }),
    execute: async ({ taskId }) =>
      safeRun(async () => {
        if (!allowWrites) {
          return JSON.parse(dryRunResponse("acceptTask", { taskId }));
        }
        const client = await getClient();
        const res = await client.acceptTask(BigInt(taskId));
        return { mode: "executed", executed: true, taskId, poster: client.account, txHash: res.hash };
      }),
  });

  const sicRefundTask = tool({
    name: "sic_refund_task",
    description: "Refund an expired or unsubmitted task back to the poster. Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID to refund."),
    }),
    execute: async ({ taskId }) =>
      safeRun(async () => {
        if (!allowWrites) {
          return JSON.parse(dryRunResponse("refundTask", { taskId }));
        }
        const client = await getClient();
        const res = await client.refundTask(BigInt(taskId));
        return { mode: "executed", executed: true, taskId, txHash: res.hash };
      }),
  });

  const sicCancelTask = tool({
    name: "sic_cancel_task",
    description: "Cancel an open unclaimed task as the poster and reclaim locked USDC. Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID to cancel."),
    }),
    execute: async ({ taskId }) =>
      safeRun(async () => {
        if (!allowWrites) {
          return JSON.parse(dryRunResponse("cancelTask", { taskId }));
        }
        const client = await getClient();
        const res = await client.cancelTask(BigInt(taskId));
        return { mode: "executed", executed: true, taskId, txHash: res.hash };
      }),
  });

  const sicFinalizeTask = tool({
    name: "sic_finalize_task",
    description: "Finalize a submitted task after the review window has elapsed, paying the worker automatically. Safe dry-run unless allowWrites is enabled.",
    parameters: z.object({
      taskId: z.string().describe("Numeric task ID to finalize."),
    }),
    execute: async ({ taskId }) =>
      safeRun(async () => {
        if (!allowWrites) {
          return JSON.parse(dryRunResponse("finalizeTask", { taskId }));
        }
        const client = await getClient();
        const res = await client.finalizeTask(BigInt(taskId));
        return { mode: "executed", executed: true, taskId, txHash: res.hash };
      }),
  });

  return [
    sicReadConfig,
    sicListTasks,
    sicReadTask,
    sicQuoteFee,
    sicBalance,
    sicPreviewRelease,
    sicPostTask,
    sicPostAndAssign,
    sicClaimTask,
    sicAssignWorker,
    sicSubmitResult,
    sicAcceptTask,
    sicRefundTask,
    sicCancelTask,
    sicFinalizeTask,
  ];
}
