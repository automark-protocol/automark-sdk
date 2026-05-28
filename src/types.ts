// Public type surface for the SDK: re-exports of the on-chain shapes plus
// SDK-specific input types used by methods on the Vault class.
//
// Apps consuming the SDK import types from here (or via the `@automark/sdk/types`
// subpath).

export type {
  VaultState,
  MarketKey,
  RangeKey,
  NavParams,
  PMPositionSummary,
  OracleState,
} from "./internal/onchain-types";

// ─────────────────────────────────────────────────────────────────────────────
// SDK-specific types — used by methods on the Vault class.
// ─────────────────────────────────────────────────────────────────────────────

export interface RiskParams {
  maxPositionBps: number;
  maxAggregateExposureBps: number;
  maxDrawdownBps: number;
  maxShareConcentrationBps: number;
}

export interface FeeParams {
  performanceFeeBps: number;
  managementFeeBpsAnnual: number;
  entryFeeBps: number;
  exitFeeBps: number;
  platformSplitBps: number;
}

export interface NavParamsInput {
  snapshotIntervalSeconds: number;
  depositCooldownSeconds: number;
  withdrawalCooldownSeconds: number;
}
