// Tests for the NAV snapshot refresh on the Vault class.
//
// Covers both Move paths:
//   - update_nav_snapshot (simple path, vault without positions) — 1 moveCall
//   - begin_nav_snapshot + N×add_oracle + finalize (vault with positions)
//
// We verify the structure of generated moveCalls by inspecting
// `tx.getData().commands` — nothing is submitted. Vault is instantiated via a
// cast (the constructor is private).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Transaction } from "@mysten/sui/transactions";
import type { MarketKey, RangeKey, VaultState } from "../internal/onchain-types";
import { Vault } from "../vault";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const addr = (hex: string): string => "0x" + hex.padStart(64, "0");

const VAULT_PKG = addr("beef");
const VAULT_ID = addr("aa11");
const SHARE_TYPE = `${addr("feed")}::acme_volatility_fund_share::ACME_VOLATILITY_FUND_SHARE`;
const QUOTE_TYPE = `${addr("dead")}::dusdc::DUSDC`;
const PREDICT_PKG = addr("c0ffee");
const PREDICT_OBJ = addr("c1");
const PM_ID = addr("c2");

const REFS = { predictPackageId: PREDICT_PKG, predictObjectId: PREDICT_OBJ };

function mkMarketKey(oracleId: string, strike = 1_000_000_000n): MarketKey {
  return {
    oracle_id: oracleId,
    expiry: 0n,
    strike,
    direction: 0,
    is_up: true,
  };
}

function mkRangeKey(oracleId: string): RangeKey {
  return {
    oracle_id: oracleId,
    expiry: 0n,
    lower_strike: 1_000_000_000n,
    higher_strike: 2_000_000_000n,
  };
}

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
    predict_manager_id: PM_ID,
    authorized_witness_type: `${VAULT_PKG}::strategy::Witness`,
    strategy_permissions: 0n,
    paused: false,
    pause_reason: 0,
    pause_ts: null,
    strategy_paused: false,
    governance_admin: addr("a0"),
    emergency_admin: addr("a1"),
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

// Constructor is private — bypass via cast for unit tests.
function mkVault(state: VaultState): Vault {
  const VaultAny = Vault as unknown as new (
    id: string,
    state: VaultState,
    packageId: string,
    shareType: string,
    quoteType: string,
  ) => Vault;
  return new VaultAny(VAULT_ID, state, VAULT_PKG, SHARE_TYPE, QUOTE_TYPE);
}

interface NormalizedCall {
  target: string;
  typeArgs: string[];
}

function extractMoveCalls(tx: Transaction): NormalizedCall[] {
  const data = tx.getData();
  return data.commands
    .filter((c: any) => c.$kind === "MoveCall")
    .map((c: any) => ({
      target: `${c.MoveCall.package}::${c.MoveCall.module}::${c.MoveCall.function}`,
      typeArgs: c.MoveCall.typeArguments,
    }));
}

// ─────────────────────────────────────────────────────────────────────────────
// uniqueOracleIds getter
// ─────────────────────────────────────────────────────────────────────────────

describe("Vault.uniqueOracleIds", () => {
  test("vault without positions returns []", () => {
    const v = mkVault(mkState());
    assert.deepEqual(v.uniqueOracleIds, []);
  });

  test("dedupes between market_keys and range_keys that share an oracle", () => {
    const O1 = addr("0a");
    const v = mkVault(
      mkState({
        tracked_market_keys: [mkMarketKey(O1, 1n), mkMarketKey(O1, 2n)],
        tracked_range_keys: [mkRangeKey(O1)],
      }),
    );
    assert.deepEqual(v.uniqueOracleIds, [O1]);
  });

  test("sorts deterministically (independent of insertion order)", () => {
    const OA = addr("0a");
    const OB = addr("0b");
    const OC = addr("0c");
    const v = mkVault(
      mkState({
        tracked_market_keys: [mkMarketKey(OC), mkMarketKey(OA)],
        tracked_range_keys: [mkRangeKey(OB)],
      }),
    );
    assert.deepEqual(v.uniqueOracleIds, [OA, OB, OC]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// refreshNavSnapshot — simple path (vault without positions)
// ─────────────────────────────────────────────────────────────────────────────

describe("Vault.refreshNavSnapshot — simple path", () => {
  test("emits 1 moveCall update_nav_snapshot when 0 positions", () => {
    const v = mkVault(mkState());
    const tx = new Transaction();
    v.refreshNavSnapshot(tx, REFS);
    const calls = extractMoveCalls(tx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target, `${VAULT_PKG}::vault::update_nav_snapshot`);
    assert.deepEqual(calls[0]!.typeArgs, [SHARE_TYPE, QUOTE_TYPE]);
  });

  test("ignores refs when the vault has no positions (passing refs is safe)", () => {
    const v = mkVault(mkState());
    const tx = new Transaction();
    v.refreshNavSnapshot(tx);
    assert.equal(extractMoveCalls(tx).length, 1);
  });

  test("accepts vault without predict_manager_id when also without positions", () => {
    const v = mkVault(mkState({ predict_manager_id: null }));
    const tx = new Transaction();
    v.refreshNavSnapshot(tx);
    const calls = extractMoveCalls(tx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target, `${VAULT_PKG}::vault::update_nav_snapshot`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// refreshNavSnapshot — builder path (vault with positions)
// ─────────────────────────────────────────────────────────────────────────────

describe("Vault.refreshNavSnapshot — with-positions path", () => {
  test("1 oracle in market_keys → begin + 1×add_oracle + finalize", () => {
    const O1 = addr("0a");
    const v = mkVault(
      mkState({ tracked_market_keys: [mkMarketKey(O1)] }),
    );
    const tx = new Transaction();
    v.refreshNavSnapshot(tx, REFS);
    const calls = extractMoveCalls(tx);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.target, `${VAULT_PKG}::vault::begin_nav_snapshot`);
    assert.equal(calls[1]!.target, `${VAULT_PKG}::vault::add_oracle_to_snapshot`);
    assert.equal(calls[2]!.target, `${VAULT_PKG}::vault::finalize_nav_snapshot`);
    // Type args propagate across all 3 calls
    for (const c of calls) {
      assert.deepEqual(c.typeArgs, [SHARE_TYPE, QUOTE_TYPE]);
    }
  });

  test("2 unique oracles (1 market + 1 range) → begin + 2×add_oracle + finalize", () => {
    const OA = addr("0a");
    const OB = addr("0b");
    const v = mkVault(
      mkState({
        tracked_market_keys: [mkMarketKey(OA)],
        tracked_range_keys: [mkRangeKey(OB)],
      }),
    );
    const tx = new Transaction();
    v.refreshNavSnapshot(tx, REFS);
    const calls = extractMoveCalls(tx);
    assert.equal(calls.length, 4);
    assert.equal(calls[0]!.target, `${VAULT_PKG}::vault::begin_nav_snapshot`);
    assert.equal(calls[1]!.target, `${VAULT_PKG}::vault::add_oracle_to_snapshot`);
    assert.equal(calls[2]!.target, `${VAULT_PKG}::vault::add_oracle_to_snapshot`);
    assert.equal(calls[3]!.target, `${VAULT_PKG}::vault::finalize_nav_snapshot`);
  });

  test("oracle shared between market + range → 1×add_oracle (dedup)", () => {
    const O1 = addr("0a");
    const v = mkVault(
      mkState({
        tracked_market_keys: [mkMarketKey(O1, 1n), mkMarketKey(O1, 2n)],
        tracked_range_keys: [mkRangeKey(O1)],
      }),
    );
    const tx = new Transaction();
    v.refreshNavSnapshot(tx, REFS);
    const calls = extractMoveCalls(tx);
    // 3 keys but 1 unique oracle → only 1 add_oracle
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.target, `${VAULT_PKG}::vault::begin_nav_snapshot`);
    assert.equal(calls[1]!.target, `${VAULT_PKG}::vault::add_oracle_to_snapshot`);
    assert.equal(calls[2]!.target, `${VAULT_PKG}::vault::finalize_nav_snapshot`);
  });

  test("throws when refs are missing but the vault has positions", () => {
    const v = mkVault(
      mkState({ tracked_market_keys: [mkMarketKey(addr("0a"))] }),
    );
    const tx = new Transaction();
    assert.throws(
      () => v.refreshNavSnapshot(tx),
      /has positions; pass `refs`/,
    );
  });

  test("throws when predict_manager_id is null but tracked_keys exist (inconsistent state)", () => {
    const v = mkVault(
      mkState({
        tracked_market_keys: [mkMarketKey(addr("0a"))],
        predict_manager_id: null,
      }),
    );
    const tx = new Transaction();
    assert.throws(
      () => v.refreshNavSnapshot(tx, REFS),
      /predict_manager_id is null/,
    );
  });

  test("throws when uniqueOracleIds exceeds the limit of 10", () => {
    const keys: MarketKey[] = [];
    for (let i = 0; i < 11; i++) {
      keys.push(mkMarketKey(addr(`${i.toString(16).padStart(2, "0")}10`)));
    }
    const v = mkVault(mkState({ tracked_market_keys: keys }));
    const tx = new Transaction();
    assert.throws(
      () => v.refreshNavSnapshot(tx, REFS),
      /exceeds limit of 10/,
    );
  });

  test("emits calls into the same tx (does not clobber pre-existing tx)", () => {
    // refresh should only append moveCalls — never wipe a prior tx
    const v = mkVault(mkState());
    const tx = new Transaction();
    tx.moveCall({
      target: `${VAULT_PKG}::other::foo`,
      arguments: [],
    });
    v.refreshNavSnapshot(tx);
    const calls = extractMoveCalls(tx);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.target, `${VAULT_PKG}::other::foo`);
    assert.equal(calls[1]!.target, `${VAULT_PKG}::vault::update_nav_snapshot`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// updateNavSnapshot — explicit shortcut (direct simple path)
// ─────────────────────────────────────────────────────────────────────────────

describe("Vault.updateNavSnapshot — explicit shortcut", () => {
  test("emits 1 moveCall even when the vault has positions (no auto-detect)", () => {
    // updateNavSnapshot is the shortcut — it does not check state. The caller
    // takes responsibility.
    const v = mkVault(
      mkState({ tracked_market_keys: [mkMarketKey(addr("0a"))] }),
    );
    const tx = new Transaction();
    v.updateNavSnapshot(tx);
    const calls = extractMoveCalls(tx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target, `${VAULT_PKG}::vault::update_nav_snapshot`);
  });
});
