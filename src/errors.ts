// Mapping of vault.move abort codes to named constants.
// The SDK exposes codes + technical names; apps own their i18n.
//
// Mirrors the E_* constants in packages/contracts/vault_primitive/sources/vault.move.

export const VAULT_ERROR_CODES = {
  E_VAULT_PAUSED: 1,
  E_STRATEGY_PAUSED: 2,
  E_UNAUTHORIZED: 3,
  E_NOT_OPERATOR: 4,
  E_ZERO_DEPOSIT: 5,
  E_ZERO_SHARES: 6,
  E_INSUFFICIENT_SHARES: 7,
  E_SNAPSHOT_TOO_EARLY: 8,
  E_SNAPSHOT_STALE: 9,
  E_TOO_EARLY: 10,
  E_UPGRADE_ALREADY_PENDING: 11,
  E_UPGRADE_TIMELOCK_NOT_ELAPSED: 12,
  E_NO_UPGRADE_PENDING: 13,
  E_INVALID_PARAM: 14,
  E_PARAM_CHANGE_NOT_ALLOWED: 15,
  E_ADMIN_CONFLICT: 16,
  E_LIQUIDATION_INSUFFICIENT: 17,
  E_WRONG_PREDICT_MANAGER: 18,
  E_WRONG_ORACLE: 19,
  E_POSITION_TOO_LARGE: 20,
  E_EXPOSURE_LIMIT_EXCEEDED: 21,
  E_MAX_POSITIONS_EXCEEDED: 22,
  E_INSUFFICIENT_PERMISSIONS: 23,
  E_SHARE_DECIMALS_NOT_6: 24,
  E_SHARE_SYMBOL_EMPTY: 25,
  E_SHARE_CURRENCY_NO_TREASURY: 26,
  E_SHARE_CURRENCY_MISMATCH: 27,
  E_WRONG_WITNESS: 30,
} as const;

export type VaultErrorName = keyof typeof VAULT_ERROR_CODES;

const CODE_TO_NAME: Record<number, VaultErrorName> = Object.fromEntries(
  Object.entries(VAULT_ERROR_CODES).map(([name, code]) => [code, name as VaultErrorName]),
);

const ABORT_RE = /MoveAbort\([^)]*\),\s*(\d+)\b/;
const SIMPLE_ABORT_RE = /,\s*(\d+)\s*\)/;

/**
 * Extract the abort_code from a MoveAbort message. Returns null when no match.
 *
 * Typical dapp-kit format:
 *   "MoveAbort(MoveLocation { ..., function_name: Some(\"...\") }, 9)"
 * The trailing number is the abort_code.
 */
export function parseMoveAbortCode(message: string): number | null {
  const m1 = message.match(ABORT_RE);
  if (m1) return Number(m1[1]);
  const m2 = message.match(SIMPLE_ABORT_RE);
  if (m2 && message.includes("MoveAbort")) return Number(m2[1]);
  return null;
}

/**
 * Returns the constant name (e.g. "E_VAULT_PAUSED") for a known abort code,
 * or null if the code does not match any mapped error.
 */
export function getErrorName(code: number): VaultErrorName | null {
  return CODE_TO_NAME[code] ?? null;
}

export interface MoveAbortInfo {
  code: number;
  name: VaultErrorName | null;
  raw: string;
}

/**
 * Parse a tx error — returns structured info for a MoveAbort, or null when it
 * is not one (RPC failure, user reject, network, etc — the app handles those).
 */
export function parseMoveAbort(err: unknown): MoveAbortInfo | null {
  if (!err) return null;
  const message = err instanceof Error ? err.message : String(err);
  const code = parseMoveAbortCode(message);
  if (code === null) return null;
  return { code, name: getErrorName(code), raw: message };
}
