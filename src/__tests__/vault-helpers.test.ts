import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Vault } from "../vault";
import type { VaultState } from "../internal/onchain-types";

// Bypass private constructor for unit tests of computed getters.
const VaultAny = Vault as unknown as new (
  id: string,
  state: VaultState,
  packageId: string,
  shareType: string,
  quoteType: string,
) => Vault;

function mkState(overrides: Partial<VaultState> = {}): VaultState {
  return {
    quote_balance: 0n,
    plp_balance: 0n,
    total_shares: 0n,
    nav: 0n,
    nav_per_share: 0n,
    aggregate_exposure: 0n,
    high_water_mark: 0n,
    last_snapshot_ts: 0n,
    pending_deposits_total: 0n,
    pending_withdrawal_shares_total: 0n,
    accrued_fees_quote: 0n,
    last_crystallization_ts: 0n,
    predict_manager_id: null,
    authorized_witness_type: "",
    strategy_permissions: 0n,
    paused: false,
    pause_reason: 0,
    pause_ts: null,
    strategy_paused: false,
    governance_admin: "0x0",
    emergency_admin: "0x0",
    tracked_market_keys: [],
    tracked_range_keys: [],
    nav_params: {
      snapshot_interval_seconds: 60n,
      deposit_cooldown_seconds: 0n,
      withdrawal_cooldown_seconds: 0n,
    },
    risk_params: {
      max_position_bps: 0n,
      max_aggregate_exposure_bps: 0n,
      max_drawdown_bps: 0n,
      max_share_concentration_bps: 0n,
    },
    fee_params: {
      performance_fee_bps: 0n,
      management_fee_bps_annual: 0n,
      entry_fee_bps: 0n,
      exit_fee_bps: 0n,
      platform_split_bps: 0n,
    },
    raw_fields: {},
    ...overrides,
  };
}

function mkVault(state: VaultState): Vault {
  return new VaultAny("0xv", state, "0xpkg", "0xs::s::S", "0xq::q::Q");
}

describe("Vault.isFrozen", () => {
  test("false when neither paused nor strategyPaused", () => {
    assert.equal(mkVault(mkState()).isFrozen, false);
  });
  test("true when paused", () => {
    assert.equal(mkVault(mkState({ paused: true })).isFrozen, true);
  });
  test("true when strategyPaused", () => {
    assert.equal(mkVault(mkState({ strategy_paused: true })).isFrozen, true);
  });
  test("true when both", () => {
    assert.equal(
      mkVault(mkState({ paused: true, strategy_paused: true })).isFrozen,
      true,
    );
  });
});

describe("Vault.maxSinglePosition", () => {
  test("= nav * max_position_bps / 10_000", () => {
    // nav=10_000 dUSDC raw = 10_000_000_000n; cap=500bps (5%)
    const v = mkVault(
      mkState({
        nav: 10_000_000_000n,
        risk_params: {
          max_position_bps: 500n,
          max_aggregate_exposure_bps: 0n,
          max_drawdown_bps: 0n,
          max_share_concentration_bps: 0n,
        },
      }),
    );
    assert.equal(v.maxSinglePosition, 500_000_000n);   // 5% of 10k = 500
  });

  test("zero NAV → zero", () => {
    const v = mkVault(
      mkState({
        nav: 0n,
        risk_params: {
          max_position_bps: 500n,
          max_aggregate_exposure_bps: 0n,
          max_drawdown_bps: 0n,
          max_share_concentration_bps: 0n,
        },
      }),
    );
    assert.equal(v.maxSinglePosition, 0n);
  });

  test("zero bps → zero", () => {
    const v = mkVault(
      mkState({
        nav: 10_000_000_000n,
        risk_params: {
          max_position_bps: 0n,
          max_aggregate_exposure_bps: 0n,
          max_drawdown_bps: 0n,
          max_share_concentration_bps: 0n,
        },
      }),
    );
    assert.equal(v.maxSinglePosition, 0n);
  });
});

describe("Vault.maxAggregateExposure", () => {
  test("= nav * max_aggregate_exposure_bps / 10_000", () => {
    const v = mkVault(
      mkState({
        nav: 10_000_000_000n,
        risk_params: {
          max_position_bps: 0n,
          max_aggregate_exposure_bps: 2000n,   // 20%
          max_drawdown_bps: 0n,
          max_share_concentration_bps: 0n,
        },
      }),
    );
    assert.equal(v.maxAggregateExposure, 2_000_000_000n);
  });
});

describe("Vault permission getters", () => {
  test("each can* getter reflects its bit", () => {
    const v = mkVault(mkState({ strategy_permissions: 0n }));
    assert.equal(v.canMintBinary, false);
    assert.equal(v.canMintRange, false);
    assert.equal(v.canPmDeposit, false);
    assert.equal(v.canPmWithdraw, false);
    assert.equal(v.canRedeemBinary, false);
    assert.equal(v.canRedeemRange, false);
    assert.equal(v.canSupplyPlp, false);
    assert.equal(v.canWithdrawPlp, false);
  });

  test("MINT_BINARY only", () => {
    // PERMISSIONS.MINT_BINARY = 1
    const v = mkVault(mkState({ strategy_permissions: 1n }));
    assert.equal(v.canMintBinary, true);
    assert.equal(v.canMintRange, false);
    assert.equal(v.canPmDeposit, false);
  });

  test("combined bits", () => {
    // MINT_BINARY (1) | MINT_RANGE (4) | PM_DEPOSIT (64) = 69
    const v = mkVault(mkState({ strategy_permissions: 69n }));
    assert.equal(v.canMintBinary, true);
    assert.equal(v.canMintRange, true);
    assert.equal(v.canPmDeposit, true);
    assert.equal(v.canPmWithdraw, false);
    assert.equal(v.canRedeemBinary, false);
  });

  test("all bits set (255)", () => {
    const v = mkVault(mkState({ strategy_permissions: 255n }));
    assert.equal(v.canMintBinary, true);
    assert.equal(v.canMintRange, true);
    assert.equal(v.canPmDeposit, true);
    assert.equal(v.canPmWithdraw, true);
    assert.equal(v.canRedeemBinary, true);
    assert.equal(v.canRedeemRange, true);
    assert.equal(v.canSupplyPlp, true);
    assert.equal(v.canWithdrawPlp, true);
  });

  test("grantedPermissions returns names of set bits", () => {
    // MINT_BINARY (1) | PM_DEPOSIT (64) = 65
    const v = mkVault(mkState({ strategy_permissions: 65n }));
    const granted = v.grantedPermissions;
    assert.ok(granted.includes("MINT_BINARY"));
    assert.ok(granted.includes("PM_DEPOSIT"));
    assert.equal(granted.length, 2);
  });

  test("grantedPermissions returns empty array when no bits", () => {
    const v = mkVault(mkState({ strategy_permissions: 0n }));
    assert.deepEqual(v.grantedPermissions, []);
  });
});

describe("Vault.openPositionsCount", () => {
  test("0 when no tracked keys", () => {
    assert.equal(mkVault(mkState()).openPositionsCount, 0);
  });
  test("sums tracked_market_keys + tracked_range_keys", () => {
    const v = mkVault(
      mkState({
        tracked_market_keys: [
          { oracle_id: "0x1", expiry: 0n, strike: 0n, direction: 0, is_up: true },
          { oracle_id: "0x2", expiry: 0n, strike: 0n, direction: 1, is_up: false },
        ],
        tracked_range_keys: [
          { oracle_id: "0x3", expiry: 0n, lower_strike: 0n, higher_strike: 1n },
        ],
      }),
    );
    assert.equal(v.openPositionsCount, 3);
  });
});

describe("Vault.timeSinceLastSnapshotMs", () => {
  test("returns Infinity when never snapshotted (ts=0)", () => {
    const v = mkVault(mkState({ last_snapshot_ts: 0n }));
    assert.equal(v.timeSinceLastSnapshotMs(1_000_000), Number.POSITIVE_INFINITY);
    assert.equal(v.timeSinceLastSnapshotMs(), Number.POSITIVE_INFINITY);
  });
  test("computes delta when ts is set", () => {
    const v = mkVault(mkState({ last_snapshot_ts: 1_700_000_000_000n }));
    assert.equal(
      v.timeSinceLastSnapshotMs(1_700_000_300_000),
      300_000,   // 5 minutes
    );
  });
  test("defaults to Date.now() when atMs omitted", () => {
    const v = mkVault(mkState({ last_snapshot_ts: BigInt(Date.now() - 1000) }));
    const age = v.timeSinceLastSnapshotMs();
    // wall-clock dependent — assert in a generous range
    assert.ok(age >= 1000 && age < 2000, `unexpected age: ${age}`);
  });
});

describe("Vault.exposureHeadroom", () => {
  test("= maxAggregateExposure - aggregate_exposure when positive", () => {
    const v = mkVault(
      mkState({
        nav: 10_000_000_000n,
        aggregate_exposure: 500_000_000n,    // 500 already deployed
        risk_params: {
          max_position_bps: 0n,
          max_aggregate_exposure_bps: 2000n, // cap = 2_000
          max_drawdown_bps: 0n,
          max_share_concentration_bps: 0n,
        },
      }),
    );
    assert.equal(v.exposureHeadroom, 1_500_000_000n);   // 2000 - 500
  });

  test("clamps to zero when already at or over cap", () => {
    const v = mkVault(
      mkState({
        nav: 10_000_000_000n,
        aggregate_exposure: 5_000_000_000n,   // way over cap
        risk_params: {
          max_position_bps: 0n,
          max_aggregate_exposure_bps: 2000n,  // cap = 2_000
          max_drawdown_bps: 0n,
          max_share_concentration_bps: 0n,
        },
      }),
    );
    assert.equal(v.exposureHeadroom, 0n);
  });

  test("equals cap when nothing deployed", () => {
    const v = mkVault(
      mkState({
        nav: 10_000_000_000n,
        aggregate_exposure: 0n,
        risk_params: {
          max_position_bps: 0n,
          max_aggregate_exposure_bps: 2000n,
          max_drawdown_bps: 0n,
          max_share_concentration_bps: 0n,
        },
      }),
    );
    assert.equal(v.exposureHeadroom, v.maxAggregateExposure);
  });
});
