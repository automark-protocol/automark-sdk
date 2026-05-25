// On-chain state shapes — use bigint to preserve u64 precision.

export interface MarketKey {
  oracle_id: string;
  expiry: bigint;
  strike: bigint;
  direction: number; // 0 = UP, 1 = DOWN (u8 on-chain)
  is_up: boolean;    // derived from direction
}

// Range key — bull-call / bear-put. Direction is not encoded (same quote).
export interface RangeKey {
  oracle_id: string;
  expiry: bigint;
  lower_strike: bigint;
  higher_strike: bigint;
}

// NAV parameters from the vault.
export interface NavParams {
  snapshot_interval_seconds: bigint;
  deposit_cooldown_seconds: bigint;
  withdrawal_cooldown_seconds: bigint;
}

export interface VaultState {
  quote_balance: bigint;
  plp_balance: bigint;
  total_shares: bigint;
  nav: bigint;
  nav_per_share: bigint;
  aggregate_exposure: bigint;
  high_water_mark: bigint;
  last_snapshot_ts: bigint;
  pending_deposits_total: bigint;
  pending_withdrawal_shares_total: bigint;
  accrued_fees_quote: bigint;
  last_crystallization_ts: bigint;
  predict_manager_id: string | null;
  authorized_witness_type: string;
  strategy_permissions: bigint;
  paused: boolean;
  pause_reason: number;
  pause_ts: bigint | null;
  strategy_paused: boolean;
  governance_admin: string;
  emergency_admin: string;
  tracked_market_keys: MarketKey[];
  tracked_range_keys: RangeKey[];
  nav_params: NavParams;
  raw_fields: unknown;
}

export interface PMPositionSummary {
  oracle_id: string;
  strike: bigint;
  is_up: boolean;
  minted_quantity: bigint;
  redeemed_quantity: bigint;
  open_quantity: bigint;
  total_cost: bigint;
  total_payout: bigint;
  realized_pnl: bigint;
  status: string;
}

export interface OracleState {
  is_settled: boolean;
  settlement_price: bigint | null;
  expiry: bigint;
}
