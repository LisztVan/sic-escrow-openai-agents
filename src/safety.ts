import { assertSupportedChain, formatUnitsExact } from "sic-escrow-mcp";

export const BASE_MAINNET_CHAIN_ID = 8453;
export const DEFAULT_MAX_TASK_USDC = 5;
export const USDC_DECIMALS = 6;

export function parseEnvFlag(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * Parses a decimal USDC string (e.g. "10" or "2.5") into 6-decimal base units (bigint)
 * without floating-point rounding drift.
 */
export function parseUsdcToBaseUnits(amountUsdc: string): bigint {
  const trimmed = amountUsdc.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(trimmed)) {
    throw new Error(
      `Invalid USDC amount "${amountUsdc}". Provide a non-negative decimal with at most 6 fractional digits (e.g. "10" or "2.5").`,
    );
  }
  const [whole, frac = ""] = trimmed.split(".");
  const padded = frac.padEnd(USDC_DECIMALS, "0");
  const baseUnits = BigInt(whole) * 1_000_000n + BigInt(padded);
  if (baseUnits <= 0n) {
    throw new Error("USDC amount must be greater than zero.");
  }
  return baseUnits;
}

/**
 * Enforces the SIC chain safety policy:
 * - Local Anvil (31337, 1337) and Base Sepolia (84532) are allowed by default.
 * - Base mainnet (8453) is REFUSED unless both explicit opt-in AND SIC_MAINNET=true are set.
 */
export function assertMainnetPolicy(chainId: number, allowMainnet = false): void {
  const envMainnet = parseEnvFlag("SIC_MAINNET");
  if (chainId === BASE_MAINNET_CHAIN_ID) {
    if (!allowMainnet || !envMainnet) {
      throw new Error(
        "Refusing Base mainnet (chain id 8453). Set both allowMainnet: true and SIC_MAINNET=true to explicitly opt into unaudited mainnet usage.",
      );
    }
  }
  assertSupportedChain(chainId, allowMainnet && envMainnet);
}

/**
 * Enforces the client-side per-task USDC spend limit (default 5 USDC).
 */
export function assertSpendCap(amountBaseUnits: bigint, maxTaskUsdc = DEFAULT_MAX_TASK_USDC): void {
  if (!Number.isFinite(maxTaskUsdc) || maxTaskUsdc <= 0) {
    throw new Error(`Invalid maxTaskUsdc: ${maxTaskUsdc}`);
  }
  const capBaseUnits = parseUsdcToBaseUnits(String(maxTaskUsdc));
  if (amountBaseUnits > capBaseUnits) {
    throw new Error(
      `Task amount ${formatUnitsExact(amountBaseUnits, USDC_DECIMALS)} USDC exceeds configured safety cap of ${maxTaskUsdc} USDC. Increase maxTaskUsdc explicitly if intended.`,
    );
  }
}

/**
 * Redacts private keys (with or without 0x prefix) from tool output and error messages.
 */
export function redactSecrets(text: string, extraSecrets: readonly (string | undefined)[] = []): string {
  let out = text;
  const candidates = [
    process.env.SIC_PRIVATE_KEY,
    process.env.PRIVATE_KEY,
    process.env.SIC_POSTER_PRIVATE_KEY,
    process.env.SIC_WORKER_PRIVATE_KEY,
    ...extraSecrets,
  ];
  for (const secret of candidates) {
    const trimmed = secret?.trim();
    if (!trimmed || trimmed.length < 16) continue;
    const bare = trimmed.replace(/^0x/i, "");
    const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?:0x)?${escaped}`, "gi"), "[redacted]");
  }
  return out;
}

export function toJsonSafe(value: unknown, extraSecrets: readonly (string | undefined)[] = []): string {
  const raw = JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
  return redactSecrets(raw, extraSecrets);
}
