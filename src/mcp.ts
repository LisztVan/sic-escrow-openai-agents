import { MCPServerStdio } from "@openai/agents";
import { parseEnvFlag } from "./safety.js";

export interface SicMcpServerOptions {
  /** Friendly name shown in OpenAI Agents SDK traces. Defaults to "sic-escrow-mcp". */
  name?: string;
  /** JSON-RPC URL (local Anvil or Base Sepolia by default). */
  rpcUrl: string;
  /** SICEscrow contract address. */
  escrowAddress: string;
  /** USDC token address. */
  usdcAddress: string;
  /** Optional signing key for write tools. Omit for read-only mode. */
  privateKey?: string;
  /** Explicit write opt-in. Defaults to false (read-only). */
  allowWrites?: boolean;
  /** Explicit Base mainnet opt-in (also requires SIC_MAINNET=true in env). Defaults to false. */
  allowMainnet?: boolean;
  /** Per-task USDC spend limit enforced by sic-escrow-mcp. Defaults to 5. */
  maxTaskUsdc?: number;
  /** Optional isolated npm cache directory to avoid concurrent npx cache races in multi-agent runs. */
  npmCacheDir?: string;
  /** Override command (defaults to "npx"). */
  command?: string;
  /** Override args (defaults to ["-y", "sic-escrow-mcp"]). */
  args?: string[];
  /** Whether to cache tool definitions after first listTools call. Defaults to true. */
  cacheToolsList?: boolean;
}

/**
 * Builds the stdio process environment for `npx -y sic-escrow-mcp` with safe defaults.
 */
export function buildSicMcpEnv(options: SicMcpServerOptions): Record<string, string> {
  const allowMainnet = Boolean(options.allowMainnet) && parseEnvFlag("SIC_MAINNET");
  const allowWrites = Boolean(options.allowWrites);

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    SIC_RPC_URL: options.rpcUrl,
    SIC_ESCROW_ADDRESS: options.escrowAddress,
    SIC_USDC_ADDRESS: options.usdcAddress,
    SIC_MCP_ALLOW_WRITES: allowWrites ? "true" : "false",
    SIC_MCP_MAX_TASK_USDC: String(options.maxTaskUsdc ?? 5),
    SIC_MAINNET: allowMainnet ? "true" : "false",
  };

  if (options.privateKey && allowWrites) {
    env.SIC_PRIVATE_KEY = options.privateKey;
  }
  if (options.npmCacheDir) {
    env.npm_config_cache = options.npmCacheDir;
  }
  return env;
}

/**
 * Creates an OpenAI Agents SDK `MCPServerStdio` instance connected to `npx -y sic-escrow-mcp`.
 *
 * Safe by default:
 * - Read-only unless `allowWrites: true`
 * - Refuses Base mainnet unless both `allowMainnet: true` and `SIC_MAINNET=true`
 */
export function createSicMcpServer(options: SicMcpServerOptions): MCPServerStdio {
  return new MCPServerStdio({
    name: options.name ?? "sic-escrow-mcp",
    command: options.command ?? "npx",
    args: options.args ?? ["-y", "sic-escrow-mcp"],
    env: buildSicMcpEnv(options),
    cacheToolsList: options.cacheToolsList ?? true,
  });
}
