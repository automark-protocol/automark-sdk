// Public type exports for SDK consumers.

export type {
  VaultState,
  MarketKey,
  RangeKey,
  NavParams,
  PMPositionSummary,
  OracleState,
} from "./internal/onchain-types";

// SDK-specific input types used by Vault methods.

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
