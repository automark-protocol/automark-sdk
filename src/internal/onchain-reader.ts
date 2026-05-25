// Reads the Vault Move object via Sui RPC and normalizes it into a typed
// VaultState shape. Isomorphic (browser + Node).

import type { SuiClient } from "@mysten/sui/client";
import type {
  VaultState,
  MarketKey,
  RangeKey,
  NavParams,
} from "./onchain-types";

function parseBalance(field: unknown): bigint {
  if (typeof field === "string") return BigInt(field);
  if (field && typeof field === "object") {
    const f = field as any;
    if (f.fields?.value !== undefined) return BigInt(f.fields.value);
    if (f.value !== undefined) return BigInt(f.value);
  }
  return 0n;
}

function parseVecSetContents(field: unknown): unknown[] {
  if (!field) return [];
  const f = field as any;
  if (Array.isArray(f?.fields?.contents)) return f.fields.contents;
  if (Array.isArray(f?.contents)) return f.contents;
  if (Array.isArray(f)) return f;
  return [];
}

export async function readVaultState(client: SuiClient, vaultId: string): Promise<VaultState> {
  const res = await client.getObject({
    id: vaultId,
    options: { showContent: true, showType: true },
  });
  if (!res.data?.content || res.data.content.dataType !== "moveObject") {
    throw new Error(`Vault ${vaultId} did not return Move object content`);
  }
  const f = (res.data.content as any).fields;

  const pauseStateFields = f.pause_state?.fields || f.pause_state || {};
  const adminsFields = f.admins?.fields || f.admins || {};
  const snapshotFields = f.last_snapshot?.fields || f.last_snapshot || {};
  const witnessTypeName =
    f.authorized_witness_type?.fields?.name ||
    f.authorized_witness_type?.name ||
    "";

  // predict_manager_id may arrive as a raw string (Option<ID> unwrapped) or as
  // an Option { vec: [id] } shape, depending on the RPC version.
  let predictManagerId: string | null = null;
  if (typeof f.predict_manager_id === "string") {
    predictManagerId = f.predict_manager_id;
  } else if (
    Array.isArray(f.predict_manager_id?.vec) &&
    f.predict_manager_id.vec.length > 0
  ) {
    predictManagerId = f.predict_manager_id.vec[0];
  } else if (
    Array.isArray(f.predict_manager_id?.fields?.vec) &&
    f.predict_manager_id.fields.vec.length > 0
  ) {
    predictManagerId = f.predict_manager_id.fields.vec[0];
  }

  // tracked_market_keys: direct array. `direction` is u8 (0=UP, 1=DOWN).
  const rawKeys = Array.isArray(f.tracked_market_keys)
    ? f.tracked_market_keys
    : parseVecSetContents(f.tracked_market_keys);
  const tracked_market_keys: MarketKey[] = rawKeys.map((entry: any) => {
    const kf = entry?.fields || entry;
    const direction = Number(kf.direction ?? 0);
    return {
      oracle_id: String(kf.oracle_id),
      expiry: BigInt(kf.expiry),
      strike: BigInt(kf.strike),
      direction,
      is_up: direction === 0,
    };
  });

  // nav_params: nested struct with 3 u64. Accepts either the direct shape or
  // `.fields` defensively.
  const npFields = f.nav_params?.fields || f.nav_params || {};
  const nav_params: NavParams = {
    snapshot_interval_seconds: BigInt(npFields.snapshot_interval_seconds ?? 0),
    deposit_cooldown_seconds: BigInt(npFields.deposit_cooldown_seconds ?? 0),
    withdrawal_cooldown_seconds: BigInt(npFields.withdrawal_cooldown_seconds ?? 0),
  };

  // tracked_range_keys: analogous, no `direction` (range has no UP/DOWN bias).
  const rawRangeKeys = Array.isArray(f.tracked_range_keys)
    ? f.tracked_range_keys
    : parseVecSetContents(f.tracked_range_keys);
  const tracked_range_keys: RangeKey[] = rawRangeKeys.map((entry: any) => {
    const kf = entry?.fields || entry;
    return {
      oracle_id: String(kf.oracle_id),
      expiry: BigInt(kf.expiry),
      lower_strike: BigInt(kf.lower_strike),
      higher_strike: BigInt(kf.higher_strike),
    };
  });

  return {
    quote_balance: parseBalance(f.quote_balance),
    plp_balance: parseBalance(f.plp_balance),
    total_shares: BigInt(f.total_shares),
    nav: BigInt(snapshotFields.nav ?? 0),
    nav_per_share: BigInt(snapshotFields.nav_per_share ?? 0),
    aggregate_exposure: BigInt(snapshotFields.aggregate_exposure ?? 0),
    // NAVSnapshot only carries 4 fields; HWM and last_crystallization_ts live
    // directly on the Vault struct.
    high_water_mark: BigInt(f.high_water_mark ?? 0),
    last_snapshot_ts: BigInt(snapshotFields.ts ?? 0),
    pending_deposits_total: BigInt(f.pending_deposits_total ?? 0),
    pending_withdrawal_shares_total: BigInt(f.pending_withdrawal_shares_total ?? 0),
    accrued_fees_quote: BigInt(f.accrued_fees_quote ?? 0),
    last_crystallization_ts: BigInt(f.last_crystallization_ts ?? 0),
    predict_manager_id: predictManagerId,
    authorized_witness_type: witnessTypeName,
    strategy_permissions: BigInt(f.strategy_permissions ?? 0),
    paused: Boolean(pauseStateFields.paused),
    pause_reason: Number(pauseStateFields.pause_reason ?? 0),
    pause_ts: pauseStateFields.pause_ts ? BigInt(pauseStateFields.pause_ts) : null,
    strategy_paused: Boolean(pauseStateFields.strategy_paused),
    governance_admin: String(adminsFields.governance_admin || ""),
    emergency_admin: String(adminsFields.emergency_admin || ""),
    tracked_market_keys,
    tracked_range_keys,
    nav_params,
    raw_fields: f,
  };
}
