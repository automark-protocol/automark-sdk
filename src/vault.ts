// Vault — main API for the vault primitive.
//
// Phase 1 (current): fetch + read getters + refresh.
// Phase 4 (current): static factory for the creation flow (publish share token →
// finalize → create).
//
// Future phases will add LP ops (requestDeposit, etc) and governance ops.
// See packages/sdk/notes/api-shape.md for the full planned scope.

import type { SuiClient, SuiTransactionBlockResponse } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64 } from "@mysten/sui/utils";
import { readVaultState } from "./internal/sui";
import type {
  VaultState,
  MarketKey,
  RangeKey,
  NavParams,
  RiskParamsState,
  FeeParamsState,
} from "./internal/onchain-types";
import type { RiskParams, FeeParams, NavParamsInput } from "./types";
import { PERMISSIONS, decomposePermissions, type PermissionName } from "./permissions";

const CLOCK_OBJECT = "0x6";
// Shared CoinRegistry — fixed Sui framework address (Mysten reserved 0x...c).
const COIN_REGISTRY_OBJECT = "0x000000000000000000000000000000000000000000000000000000000000000c";

// Defensive cap for the `refreshNavSnapshot` path with positions — each oracle
// costs 1 moveCall plus key iteration plus on-chain reads of Predict+Oracle.
// 10 is the design-recommended ceiling (apps/keeper/notes/nav-snapshot.md §4).
// Above that, split into multiple PTBs or batch manually.
const MAX_ORACLES_PER_REFRESH = 10;

// ─────────────────────────────────────────────────────────────────────────────
// Phase 4 — Creation types
// ─────────────────────────────────────────────────────────────────────────────

export interface PublishedShareToken {
  sharePackageId: string;
  shareType: string;
  treasuryCapId: string;
  currencyReceivingId: string;
}

export interface PublishedStrategy {
  strategyPackageId: string;
  // Full witness type, ready to use in create_vault as witnessType.
  // Format: `${packageId}::${moduleName}::${structName}` — e.g. "0xab..::strategy::Witness".
  witnessType: string;
}

export interface FinalizeShareRegistrationParams {
  sender: string;
  shareType: string;
  currencyReceivingId: string;
  currencyReceivingVersion: string;
  currencyReceivingDigest: string;
}

export interface CreateVaultParams {
  sender: string;
  vaultPackageId: string;
  predictPackageId: string;
  shareType: string;
  quoteType: string;
  treasuryCapId: string;
  // Currency<P> shared object — the Gap 6 partial fix requires `&Currency<P>`
  // in create_vault to validate decimals/symbol/treasury_cap_id on-chain.
  shareCurrencyId: string;

  // Witness type — placeholder for MVP (configured later via replace_strategy).
  witnessType: string;

  // Initial quote: must be > 0. The SDK splits from an existing coin.
  initialQuoteCoinId: string;
  initialQuoteAmountMicros: bigint;

  riskParams: RiskParams;
  feeParams: FeeParams;
  navParams: NavParamsInput;

  governanceAdmin: string;
  emergencyAdmin: string;
  creatorAddress: string;
  platformTreasury: string;
  initialPermissions: number;
  operatorAddress: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Type parsing helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parse `${pkg}::vault::Vault<P, Q>` → { packageId, shareType, quoteType }.
 * Generics may contain nested `::` (e.g. `0xabc::module::Struct<0xdef::x::Y>`),
 * so the middle split must respect bracket depth.
 */
function parseVaultType(objectType: string): {
  packageId: string;
  shareType: string;
  quoteType: string;
} {
  const ltIdx = objectType.indexOf("<");
  const gtIdx = objectType.lastIndexOf(">");
  if (ltIdx < 0 || gtIdx < 0 || gtIdx < ltIdx) {
    throw new Error(`parseVaultType: type without generics — ${objectType}`);
  }
  const head = objectType.slice(0, ltIdx);
  const inner = objectType.slice(ltIdx + 1, gtIdx);
  const pkgMatch = head.match(/^(0x[0-9a-fA-F]+)::vault::Vault$/);
  if (!pkgMatch) {
    throw new Error(`parseVaultType: unexpected head — ${head}`);
  }
  // Split on a top-level (depth 0) comma.
  let depth = 0;
  let split = -1;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "<") depth++;
    else if (c === ">") depth--;
    else if (c === "," && depth === 0) {
      split = i;
      break;
    }
  }
  if (split < 0) {
    throw new Error(`parseVaultType: type args have no split — ${inner}`);
  }
  return {
    packageId: pkgMatch[1]!,
    shareType: inner.slice(0, split).trim(),
    quoteType: inner.slice(split + 1).trim(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Vault class
// ─────────────────────────────────────────────────────────────────────────────

export class Vault {
  private constructor(
    public readonly id: string,
    private state: VaultState,
    /** Package ID of the vault primitive (extracted from objectType). */
    public readonly packageId: string,
    /** Full share token type `${pkg}::${mod}::${STRUCT}`. */
    public readonly shareType: string,
    /** Full quote token type (e.g. dUSDC). */
    public readonly quoteType: string,
  ) {}

  /**
   * Reads vault state on-chain and returns a ready-to-use instance.
   * Captures packageId + shareType + quoteType from the objectType — these do
   * not change over the lifetime of the vault, so they stay immutable on the
   * instance.
   */
  static async fetch(id: string, opts: { suiClient: SuiClient }): Promise<Vault> {
    const [state, typeRes] = await Promise.all([
      readVaultState(opts.suiClient, id),
      opts.suiClient.getObject({ id, options: { showType: true } }),
    ]);
    const objectType = typeRes.data?.type;
    if (!objectType) {
      throw new Error(`Vault ${id}: getObject did not return type`);
    }
    const { packageId, shareType, quoteType } = parseVaultType(objectType);
    return new Vault(id, state, packageId, shareType, quoteType);
  }

  /**
   * Re-reads on-chain state and updates in-place. Use after a tx that mutates
   * the vault. Does not re-fetch the type — that one does not change.
   */
  async refresh(opts: { suiClient: SuiClient }): Promise<void> {
    this.state = await readVaultState(opts.suiClient, this.id);
  }

  // ─── Instance methods — tx builders (api-shape §"Fluent pattern") ───────────

  /**
   * Adds `crystallize_fees` (and optionally a NAV refresh beforehand) to an
   * existing PTB. Permissionless — any address may call it.
   *
   * Typical usage:
   *   const vault = await Vault.fetch(vaultId, { suiClient });
   *   const tx = new Transaction();
   *   vault.crystallizeFees(tx, { refs: { predictPackageId, predictObjectId } });
   *   await signAndExecute({ transaction: tx });
   *
   * `includeNavRefresh` (default `true`) prepends `refreshNavSnapshot`, which
   * auto-selects between the simple path and the builder path (see
   * `refreshNavSnapshot`). If the vault has positions, `refs` is required when
   * `includeNavRefresh` is true.
   */
  crystallizeFees(
    tx: Transaction,
    opts: {
      includeNavRefresh?: boolean;
      refs?: { predictPackageId: string; predictObjectId: string };
    } = {},
  ): void {
    if (opts.includeNavRefresh !== false) {
      this.refreshNavSnapshot(tx, opts.refs);
    }
    tx.moveCall({
      target: `${this.packageId}::vault::crystallize_fees`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [tx.object(this.id), tx.object(CLOCK_OBJECT)],
    });
  }

  // ─── NAV snapshot refresh ──────────────────────────────────────────────
  //
  // Move exposes 2 paths to refresh `vault.last_snapshot`:
  //
  //   1. update_nav_snapshot               — only works with 0 open positions
  //   2. begin + N×add_oracle + finalize   — hot-potato builder for MtM with
  //                                          positions, 1 add per unique oracle
  //
  // `refreshNavSnapshot` is the preferred method: it reads `uniqueOracleIds`
  // and chooses the path. `updateNavSnapshot` stays public as an explicit
  // shortcut for callers that know the vault has no positions (e.g. smoke
  // scripts).

  /**
   * Refreshes the NAV snapshot, automatically choosing between the simple path
   * (`update_nav_snapshot`, 1 moveCall) and the with-positions path
   * (`begin_nav_snapshot` + N×`add_oracle_to_snapshot` + `finalize_nav_snapshot`,
   * 2+N moveCalls where N = `uniqueOracleIds.length`).
   *
   * Preconditions the caller must validate (not checked here):
   *   - `elapsed >= snapshot_interval_seconds` (otherwise aborts E_SNAPSHOT_TOO_EARLY)
   *   - vault is not paused and not compromised
   *
   * The caller should run its own freshness check before invoking this — the
   * SDK does not gate on staleness.
   *
   * @param tx Destination Transaction (mutated in-place)
   * @param refs Predict refs — required if the vault has positions; ignored otherwise
   * @throws Error if the vault has positions but `refs` is missing or `predictManagerId` is null
   * @throws Error if `uniqueOracleIds.length > MAX_ORACLES_PER_REFRESH` (gas budget)
   */
  refreshNavSnapshot(
    tx: Transaction,
    refs?: { predictPackageId: string; predictObjectId: string },
  ): void {
    const oracleIds = this.uniqueOracleIds;

    if (oracleIds.length === 0) {
      this.updateNavSnapshot(tx);
      return;
    }

    if (!refs) {
      throw new Error(
        "refreshNavSnapshot: vault has positions; pass `refs` with predictPackageId/predictObjectId",
      );
    }
    const predictManagerId = this.state.predict_manager_id;
    if (!predictManagerId) {
      throw new Error(
        "refreshNavSnapshot: vault has tracked_keys but predict_manager_id is null — inconsistent state",
      );
    }
    if (oracleIds.length > MAX_ORACLES_PER_REFRESH) {
      throw new Error(
        `refreshNavSnapshot: ${oracleIds.length} unique oracles exceeds limit ` +
          `of ${MAX_ORACLES_PER_REFRESH} (gas budget). Split into multiple PTBs.`,
      );
    }

    const builder = this.navSnapshotBegin(tx);
    for (const oracleId of oracleIds) {
      this.navSnapshotAddOracle(tx, builder, oracleId, refs, predictManagerId);
    }
    this.navSnapshotFinalize(tx, builder);
  }

  /**
   * Shortcut for `vault::update_nav_snapshot` (the simple path). Only works
   * when the vault has 0 positions AND at least `snapshot_interval_seconds`
   * has elapsed since the last snapshot. On a vault with positions it aborts
   * with E_INVALID_PARAM.
   *
   * **Prefer `refreshNavSnapshot`** which picks the right path automatically.
   * Kept public for callers that know there are no positions (smoke scripts,
   * flows where redeem-all is guaranteed).
   */
  updateNavSnapshot(tx: Transaction): void {
    tx.moveCall({
      target: `${this.packageId}::vault::update_nav_snapshot`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [tx.object(this.id), tx.object(CLOCK_OBJECT)],
    });
  }

  // Private helpers — mirror the Move hot-potato builder. Named to avoid
  // colliding with any public method; grouped under the `navSnapshot` prefix.

  private navSnapshotBegin(tx: Transaction) {
    return tx.moveCall({
      target: `${this.packageId}::vault::begin_nav_snapshot`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [tx.object(this.id), tx.object(CLOCK_OBJECT)],
    });
  }

  private navSnapshotAddOracle(
    tx: Transaction,
    builder: ReturnType<Transaction["moveCall"]>,
    oracleId: string,
    refs: { predictPackageId: string; predictObjectId: string },
    predictManagerId: string,
  ): void {
    tx.moveCall({
      target: `${this.packageId}::vault::add_oracle_to_snapshot`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        builder,
        tx.object(this.id),
        tx.object(refs.predictObjectId),
        tx.object(predictManagerId),
        tx.object(oracleId),
        tx.object(CLOCK_OBJECT),
      ],
    });
  }

  private navSnapshotFinalize(
    tx: Transaction,
    builder: ReturnType<Transaction["moveCall"]>,
  ): void {
    tx.moveCall({
      target: `${this.packageId}::vault::finalize_nav_snapshot`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [builder, tx.object(this.id)],
    });
  }

  // ─── Trading: mint binary/range via strategy template wrapper ──────────────
  //
  // Calls `${strategyPkg}::strategy::mint_{binary,range}` which internally
  // builds the Witness {} and delegates to vault::execute_predict_mint_*.
  //
  // Pre-checks are the caller's responsibility (client-side validation before
  // the tx):
  //   - vault.paused === false
  //   - vault.strategyPaused === false
  //   - vault.predictManagerId !== null
  //   - amount does not exceed max_position_bps × NAV (E_POSITION_TOO_LARGE)
  //   - aggregate exposure does not exceed max_aggregate_exposure_bps
  //     (E_EXPOSURE_LIMIT_EXCEEDED)
  //
  // Common on-chain failures:
  //   - EFairPriceAlreadySettled: degenerate oracle SVI for the strike (outside the valid range)
  //   - ETradingPaused: predict-wide pause
  //   - EInvalidStrike: strike does not land on the oracle grid (check tick_size)

  /**
   * Mint a binary position via the strategy template wrapper. Adds a moveCall
   * to the existing `tx`; does not submit. The caller uses
   * `useSignAndExecuteTransaction()`.
   */
  mintBinary(
    tx: Transaction,
    params: {
      /** Package ID of the strategy template deployed by this vault. */
      strategyPackageId: string;
      /** Module name of the strategy template (default "strategy"). */
      strategyModule?: string;
      /** Package ID of deepbook_predict. */
      predictPackageId: string;
      /** Shared object ID of Predict (chain config). */
      predictObjectId: string;
      /** Oracle SVI shared object ID (of the selected market). */
      oracleId: string;
      /** Raw strike in 1e9 scale (from the oracle). */
      strike: bigint;
      /** true = "closes above", false = "closes below". */
      isUp: boolean;
      /** Raw quantity — how many contracts to mint. */
      quantity: bigint;
    },
  ): void {
    if (!this.state.predict_manager_id) {
      throw new Error("Vault has no predict_manager_id — cannot mint");
    }
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::mint_binary`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(params.predictObjectId),
        tx.object(this.state.predict_manager_id),
        tx.object(params.oracleId),
        tx.pure.u64(params.strike),
        tx.pure.bool(params.isUp),
        tx.pure.u64(params.quantity),
        tx.object(CLOCK_OBJECT),
      ],
    });
  }

  /**
   * Mint a range position. lower/higher strikes in 1e9 scale.
   */
  mintRange(
    tx: Transaction,
    params: {
      strategyPackageId: string;
      strategyModule?: string;
      predictPackageId: string;
      predictObjectId: string;
      oracleId: string;
      lowerStrike: bigint;
      higherStrike: bigint;
      quantity: bigint;
    },
  ): void {
    if (!this.state.predict_manager_id) {
      throw new Error("Vault has no predict_manager_id — cannot mint");
    }
    if (params.higherStrike <= params.lowerStrike) {
      throw new Error("higherStrike must be > lowerStrike");
    }
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::mint_range`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(params.predictObjectId),
        tx.object(this.state.predict_manager_id),
        tx.object(params.oracleId),
        tx.pure.u64(params.lowerStrike),
        tx.pure.u64(params.higherStrike),
        tx.pure.u64(params.quantity),
        tx.object(CLOCK_OBJECT),
      ],
    });
  }

  // ─── PM custody (mint/redeem siblings) ─────────────────────────────────
  //
  // mint binary/range pull from PM.balance, redeem deposits there. The vault
  // must fund the PM before minting and bring proceeds back after redeeming,
  // otherwise capital sits idle in the PM and is excluded from the NAV
  // snapshot.
  //
  // Convention: bundle `pm_deposit + mint` in the same PTB (Sui atomicity),
  // and `redeem + pm_withdraw` in the closing PTB.

  /**
   * Move `amount` (in raw quote, e.g. dUSDC × 1e6) from vault.quote_balance →
   * PredictManager.balance. Call before mintBinary/mintRange in the same PTB.
   */
  pmDeposit(
    tx: Transaction,
    params: {
      strategyPackageId: string;
      strategyModule?: string;
      amount: bigint;
    },
  ): void {
    if (!this.state.predict_manager_id) {
      throw new Error("Vault has no predict_manager_id — cannot deposit to PM");
    }
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::pm_deposit`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(this.state.predict_manager_id),
        tx.pure.u64(params.amount),
      ],
    });
  }

  /**
   * Move `amount` from PredictManager.balance → vault.quote_balance. Call
   * after redeemBinary/redeemRange to bring proceeds back to the vault.
   */
  pmWithdraw(
    tx: Transaction,
    params: {
      strategyPackageId: string;
      strategyModule?: string;
      amount: bigint;
    },
  ): void {
    if (!this.state.predict_manager_id) {
      throw new Error("Vault has no predict_manager_id — cannot withdraw from PM");
    }
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::pm_withdraw`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(this.state.predict_manager_id),
        tx.pure.u64(params.amount),
      ],
    });
  }

  // ─── Redeem (mint siblings) ────────────────────────────────────────────────
  //
  // Close an open binary/range position. Proceeds (payout if won; zero if
  // lost) land in PredictManager.balance — call pmWithdraw after to bring
  // back to vault.quote_balance.
  //
  // Common bundle pattern: [redeemBinary, pmWithdraw] in one PTB.

  /**
   * Redeem a binary position. Same params shape as mintBinary.
   */
  redeemBinary(
    tx: Transaction,
    params: {
      strategyPackageId: string;
      strategyModule?: string;
      predictPackageId: string;
      predictObjectId: string;
      oracleId: string;
      strike: bigint;
      isUp: boolean;
      quantity: bigint;
    },
  ): void {
    if (!this.state.predict_manager_id) {
      throw new Error("Vault has no predict_manager_id — cannot redeem");
    }
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::redeem_binary`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(params.predictObjectId),
        tx.object(this.state.predict_manager_id),
        tx.object(params.oracleId),
        tx.pure.u64(params.strike),
        tx.pure.bool(params.isUp),
        tx.pure.u64(params.quantity),
        tx.object(CLOCK_OBJECT),
      ],
    });
  }

  /**
   * Redeem a range position. Same params shape as mintRange.
   */
  redeemRange(
    tx: Transaction,
    params: {
      strategyPackageId: string;
      strategyModule?: string;
      predictPackageId: string;
      predictObjectId: string;
      oracleId: string;
      lowerStrike: bigint;
      higherStrike: bigint;
      quantity: bigint;
    },
  ): void {
    if (!this.state.predict_manager_id) {
      throw new Error("Vault has no predict_manager_id — cannot redeem");
    }
    if (params.higherStrike <= params.lowerStrike) {
      throw new Error("higherStrike must be > lowerStrike");
    }
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::redeem_range`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(params.predictObjectId),
        tx.object(this.state.predict_manager_id),
        tx.object(params.oracleId),
        tx.pure.u64(params.lowerStrike),
        tx.pure.u64(params.higherStrike),
        tx.pure.u64(params.quantity),
        tx.object(CLOCK_OBJECT),
      ],
    });
  }

  // ─── PLP (Predict Liquidity Pool) ──────────────────────────────────────────
  //
  // Supply/withdraw quote to/from the PLP. Reads/writes vault.quote_balance
  // directly — no PM custody flow needed.

  /**
   * Supply quote from vault.quote_balance → PLP. Returns PLP shares.
   */
  supplyPlp(
    tx: Transaction,
    params: {
      strategyPackageId: string;
      strategyModule?: string;
      predictPackageId: string;
      predictObjectId: string;
      amount: bigint;
    },
  ): void {
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::supply_plp`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(params.predictObjectId),
        tx.pure.u64(params.amount),
        tx.object(CLOCK_OBJECT),
      ],
    });
  }

  /**
   * Withdraw PLP shares → vault.quote_balance. `sharesAmount` is PLP shares
   * (NOT quote — what you got back from supplyPlp).
   */
  withdrawPlp(
    tx: Transaction,
    params: {
      strategyPackageId: string;
      strategyModule?: string;
      predictPackageId: string;
      predictObjectId: string;
      sharesAmount: bigint;
    },
  ): void {
    const module = params.strategyModule ?? "strategy";
    tx.moveCall({
      target: `${params.strategyPackageId}::${module}::withdraw_plp`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [
        tx.object(this.id),
        tx.object(params.predictObjectId),
        tx.pure.u64(params.sharesAmount),
        tx.object(CLOCK_OBJECT),
      ],
    });
  }

  /**
   * Parses `authorizedWitnessType` (format `${pkg}::${module}::${struct}`)
   * to extract the package + module of the vault's strategy template. Useful
   * for calling `mintBinary` / `mintRange` without hardcoding.
   */
  parseStrategyType(): { packageId: string; module: string } {
    const witness = this.state.authorized_witness_type;
    const parts = witness.split("::");
    if (parts.length !== 3) {
      throw new Error(`invalid authorized_witness_type: ${witness}`);
    }
    return { packageId: parts[0], module: parts[1] };
  }

  // ─── Read getters — all the relevant fields of VaultState ──────────────────

  get rawState(): VaultState { return this.state; }
  get quoteBalance(): bigint { return this.state.quote_balance; }
  get plpBalance(): bigint { return this.state.plp_balance; }
  get totalShares(): bigint { return this.state.total_shares; }
  get nav(): bigint { return this.state.nav; }
  get navPerShare(): bigint { return this.state.nav_per_share; }
  get aggregateExposure(): bigint { return this.state.aggregate_exposure; }
  get highWaterMark(): bigint { return this.state.high_water_mark; }
  get lastSnapshotTs(): bigint { return this.state.last_snapshot_ts; }
  get pendingDepositsTotal(): bigint { return this.state.pending_deposits_total; }
  get pendingWithdrawalSharesTotal(): bigint { return this.state.pending_withdrawal_shares_total; }
  get accruedFeesQuote(): bigint { return this.state.accrued_fees_quote; }
  get lastCrystallizationTs(): bigint { return this.state.last_crystallization_ts; }
  get predictManagerId(): string | null { return this.state.predict_manager_id; }
  get authorizedWitnessType(): string { return this.state.authorized_witness_type; }
  get strategyPermissions(): bigint { return this.state.strategy_permissions; }
  get paused(): boolean { return this.state.paused; }
  get pauseReason(): number { return this.state.pause_reason; }
  get pauseTs(): bigint | null { return this.state.pause_ts; }
  get strategyPaused(): boolean { return this.state.strategy_paused; }
  get governanceAdmin(): string { return this.state.governance_admin; }
  get emergencyAdmin(): string { return this.state.emergency_admin; }
  get trackedMarketKeys(): MarketKey[] { return this.state.tracked_market_keys; }
  get trackedRangeKeys(): RangeKey[] { return this.state.tracked_range_keys; }
  get navParams(): NavParams { return this.state.nav_params; }
  /** Immutable anti-rug caps (governance can propose a change with a timelock). */
  get riskParams(): RiskParamsState { return this.state.risk_params; }
  /** Fee schedule + platform split. Changes via governance only in an LP-favorable direction. */
  get feeParams(): FeeParamsState { return this.state.fee_params; }

  /**
   * Deterministic list (deduplicated, sorted) of oracle IDs referenced by
   * `tracked_market_keys` + `tracked_range_keys`. Empty = vault with no
   * positions.
   *
   * Used by `refreshNavSnapshot` to choose between the simple path and the
   * builder path, and to enumerate unique oracles in the with-positions path
   * (1 `add_oracle_to_snapshot` per oracle, not per key — Move iterates the
   * keys for that oracle internally).
   */
  get uniqueOracleIds(): string[] {
    const set = new Set<string>();
    for (const k of this.state.tracked_market_keys) set.add(k.oracle_id);
    for (const k of this.state.tracked_range_keys) set.add(k.oracle_id);
    return [...set].sort();
  }

  // ─── Computed convenience getters ──────────────────────────────────────────
  //
  // Derived from existing fields — shortcuts for common math that plugin
  // builders would do repeatedly. They do not make decisions (no comparisons,
  // no suggestions); they only spare repetitive arithmetic and the bugs that
  // tend to come with it.

  /** `paused || strategyPaused` — true if either flag is set. */
  get isFrozen(): boolean {
    return this.state.paused || this.state.strategy_paused;
  }

  /**
   * Maximum size for a single new position, derived from current NAV ×
   * `riskParams.max_position_bps / 10_000`. The vault rejects any trade
   * larger than this with `EPositionTooLarge`.
   */
  get maxSinglePosition(): bigint {
    return (this.state.nav * this.state.risk_params.max_position_bps) / 10_000n;
  }

  /**
   * Maximum total exposure allowed across all open positions, derived from
   * current NAV × `riskParams.max_aggregate_exposure_bps / 10_000`. The vault
   * rejects any trade that would push the sum over this with
   * `EExposureLimitExceeded`.
   */
  get maxAggregateExposure(): bigint {
    return (
      (this.state.nav * this.state.risk_params.max_aggregate_exposure_bps) /
      10_000n
    );
  }

  /**
   * How much more exposure the vault can take before hitting the aggregate
   * cap. Always `>= 0n` (clamped). Plugins should size new positions against
   * this rather than against `maxSinglePosition` alone.
   */
  get exposureHeadroom(): bigint {
    const max = this.maxAggregateExposure;
    return max > this.state.aggregate_exposure
      ? max - this.state.aggregate_exposure
      : 0n;
  }

  /**
   * Total number of open positions (binary + range). Useful for guards like
   * "don't open another position if I already have N stacked", or for
   * deciding whether to refresh the NAV via the simple path or the
   * with-positions builder path.
   */
  get openPositionsCount(): number {
    return (
      this.state.tracked_market_keys.length +
      this.state.tracked_range_keys.length
    );
  }

  /**
   * Milliseconds since the last NAV snapshot, computed against `atMs`
   * (defaults to `Date.now()`; pass `ctx.now` from a plugin tick to align
   * with the tick's logical time).
   *
   * Returns `Number.POSITIVE_INFINITY` when the vault has never been
   * snapshotted (`last_snapshot_ts === 0n`) — so a check like
   * `age > threshold` Just Works without a null guard.
   *
   * Useful for staleness guards: if you're about to crystallize fees or
   * refresh NAV, this tells you whether the on-chain snapshot is still
   * fresh enough to act on.
   */
  timeSinceLastSnapshotMs(atMs?: number): number {
    const lastMs = this.state.last_snapshot_ts;
    if (lastMs === 0n) return Number.POSITIVE_INFINITY;
    const now = atMs ?? Date.now();
    return now - Number(lastMs);
  }

  // ─── Permission getters (derived from strategy_permissions bitfield) ────────
  //
  // Each `can*` returns true if the vault grants the corresponding op to its
  // strategy. Use as a pre-flight before returning an Action:
  //
  //   if (!ctx.vault.canMintBinary) {
  //     return [{ kind: "noop", reason: "vault doesn't grant MINT_BINARY" }];
  //   }
  //
  // The runtime's Executor performs the same check before submitting, so
  // forgetting to call this only costs you one rejected tick (no gas, no
  // chain mutation). The vault primitive enforces these on-chain too —
  // defense in depth.

  private hasPermission(bit: number): boolean {
    return (this.state.strategy_permissions & BigInt(bit)) !== 0n;
  }

  get canMintBinary():   boolean { return this.hasPermission(PERMISSIONS.MINT_BINARY); }
  get canRedeemBinary(): boolean { return this.hasPermission(PERMISSIONS.REDEEM_BINARY); }
  get canMintRange():    boolean { return this.hasPermission(PERMISSIONS.MINT_RANGE); }
  get canRedeemRange():  boolean { return this.hasPermission(PERMISSIONS.REDEEM_RANGE); }
  get canSupplyPlp():    boolean { return this.hasPermission(PERMISSIONS.SUPPLY_PLP); }
  get canWithdrawPlp():  boolean { return this.hasPermission(PERMISSIONS.WITHDRAW_PLP); }
  get canPmDeposit():    boolean { return this.hasPermission(PERMISSIONS.PM_DEPOSIT); }
  get canPmWithdraw():   boolean { return this.hasPermission(PERMISSIONS.PM_WITHDRAW); }

  /**
   * Names of all permissions currently granted to the strategy. Useful for
   * error messages, logging, and debugging ("which ops can my plugin call
   * on this vault?").
   */
  get grantedPermissions(): PermissionName[] {
    return decomposePermissions(this.state.strategy_permissions);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Phase 4 — Creation flow
  //
  // 3 sequential transactions (each one signed by the user via wallet):
  //   1. publishShareTokenTx          → publishes the package that defines Coin<P>
  //   2. finalizeShareRegistrationTx  → promotes Currency<P> to shared
  //   3. create                       → predict::create_manager + vault::create_vault (atomic)
  //
  // The SDK provides builders + parsers. The app orchestrates the sequence.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * TX 1 — Publishes the share-token package (creates Coin<P> + Currency<P> +
   * TreasuryCap).
   *
   * `modules`/`dependencies` come from compiling the share_token_template
   * (generated by studio /build or a script). After executing this tx, call
   * `parsePublishedShareToken` on the response to obtain the IDs.
   */
  static publishShareTokenTx(params: {
    modules: string[];
    dependencies: string[];
    sender: string;
  }): Transaction {
    const tx = new Transaction();
    tx.setSender(params.sender);

    const [upgradeCap] = tx.publish({
      modules: params.modules.map((m) => Array.from(fromBase64(m))),
      dependencies: params.dependencies,
    });

    tx.transferObjects([upgradeCap], tx.pure.address(params.sender));
    return tx;
  }

  /**
   * Extract IDs from the TX 1 response.
   */
  static parsePublishedShareToken(
    res: SuiTransactionBlockResponse,
    moduleName: string,
    structName: string,
  ): PublishedShareToken {
    let sharePackageId: string | undefined;
    let treasuryCapId: string | undefined;
    let currencyReceivingId: string | undefined;

    for (const change of res.objectChanges ?? []) {
      if (change.type === "published") {
        sharePackageId = change.packageId;
      } else if (change.type === "created" && "objectType" in change) {
        const ot = change.objectType;
        if (ot.includes("::coin::TreasuryCap<") && ot.includes(structName)) {
          treasuryCapId = change.objectId;
        } else if (ot.includes("::coin_registry::Currency<") && ot.includes(structName)) {
          currencyReceivingId = change.objectId;
        }
      }
    }

    if (!sharePackageId) throw new Error("publishShareToken: package not found in objectChanges");
    if (!treasuryCapId) throw new Error("publishShareToken: TreasuryCap not found in objectChanges");
    if (!currencyReceivingId) throw new Error("publishShareToken: Currency receiving not found in objectChanges");

    return {
      sharePackageId,
      shareType: `${sharePackageId}::${moduleName}::${structName}`,
      treasuryCapId,
      currencyReceivingId,
    };
  }

  /**
   * Publish the strategy-module package (witness + public wrappers).
   *
   * Used by studio /build after publishing the share token.
   * `modules`/`dependencies` come from the /vaults/strategy/compile endpoint.
   * Then call `parsePublishedStrategy` on the response to extract packageId +
   * witnessType.
   */
  static publishStrategyTx(params: {
    modules: string[];
    dependencies: string[];
    sender: string;
  }): Transaction {
    const tx = new Transaction();
    tx.setSender(params.sender);

    const [upgradeCap] = tx.publish({
      modules: params.modules.map((m) => Array.from(fromBase64(m))),
      dependencies: params.dependencies,
    });

    tx.transferObjects([upgradeCap], tx.pure.address(params.sender));
    return tx;
  }

  /**
   * Extract packageId + witnessType from the strategy publish response.
   *
   * Studio generates strategy modules with module_name = "strategy" and
   * struct_name = "Witness" (PascalCase to avoid the OTW rule). witnessType
   * is ready to pass into `create_vault`.
   */
  static parsePublishedStrategy(
    res: SuiTransactionBlockResponse,
    moduleName: string,
    structName: string,
  ): PublishedStrategy {
    let strategyPackageId: string | undefined;
    for (const change of res.objectChanges ?? []) {
      if (change.type === "published") {
        strategyPackageId = change.packageId;
        break;
      }
    }
    if (!strategyPackageId) {
      throw new Error("publishStrategy: package not found in objectChanges");
    }
    return {
      strategyPackageId,
      witnessType: `${strategyPackageId}::${moduleName}::${structName}`,
    };
  }

  /**
   * TX 2 — Finalizes Currency registration in coin_registry (promotes to shared).
   */
  static finalizeShareRegistrationTx(params: FinalizeShareRegistrationParams): Transaction {
    const tx = new Transaction();
    tx.setSender(params.sender);

    tx.moveCall({
      target: "0x2::coin_registry::finalize_registration",
      typeArguments: [params.shareType],
      arguments: [
        // &mut CoinRegistry — fixed shared object from the Sui framework
        tx.object(COIN_REGISTRY_OBJECT),
        // Receiving<Currency<T>> — TTO in the CoinRegistry inbox after publish
        tx.receivingRef({
          objectId: params.currencyReceivingId,
          version: params.currencyReceivingVersion,
          digest: params.currencyReceivingDigest,
        }),
      ],
    });

    return tx;
  }

  /**
   * TX 3 — Creates PredictManager + Vault in the same atomic tx.
   *
   * After executing, use `parseCreatedVaultId` on the response to obtain
   * vaultId.
   *
   * ⚠️ The argument order of create_vault matches vault.move:551-567 — see
   * the code below. The Gap 6 partial fix added share_currency at position 3.
   */
  static create(params: CreateVaultParams): Transaction {
    const tx = new Transaction();
    tx.setSender(params.sender);

    // Step 1: create PredictManager — returns ID via TransactionArgument
    const pmId = tx.moveCall({
      target: `${params.predictPackageId}::predict::create_manager`,
    });

    // Step 2: build param structs
    const riskParams = tx.moveCall({
      target: `${params.vaultPackageId}::vault::new_risk_params`,
      arguments: [
        tx.pure.u64(params.riskParams.maxPositionBps),
        tx.pure.u64(params.riskParams.maxAggregateExposureBps),
        tx.pure.u64(params.riskParams.maxDrawdownBps),
        tx.pure.u64(params.riskParams.maxShareConcentrationBps),
      ],
    });

    const feeParams = tx.moveCall({
      target: `${params.vaultPackageId}::vault::new_fee_params`,
      arguments: [
        tx.pure.u64(params.feeParams.performanceFeeBps),
        tx.pure.u64(params.feeParams.managementFeeBpsAnnual),
        tx.pure.u64(params.feeParams.entryFeeBps),
        tx.pure.u64(params.feeParams.exitFeeBps),
        tx.pure.u64(params.feeParams.platformSplitBps),
      ],
    });

    const navParams = tx.moveCall({
      target: `${params.vaultPackageId}::vault::new_nav_params`,
      arguments: [
        tx.pure.u64(params.navParams.snapshotIntervalSeconds),
        tx.pure.u64(params.navParams.depositCooldownSeconds),
        tx.pure.u64(params.navParams.withdrawalCooldownSeconds),
      ],
    });

    // Step 3: witness TypeName via std::type_name::with_defining_ids<W>()
    const witnessTypeName = tx.moveCall({
      target: `0x1::type_name::with_defining_ids`,
      typeArguments: [params.witnessType],
    });

    // Step 4: Option<address> for the operator
    const operatorOpt = tx.pure(
      bcs.option(bcs.Address).serialize(params.operatorAddress).toBytes(),
    );

    // Step 5: split initial quote
    const [initialQuote] = tx.splitCoins(tx.object(params.initialQuoteCoinId), [
      tx.pure.u64(params.initialQuoteAmountMicros),
    ]);

    // Step 6: create_vault
    tx.moveCall({
      target: `${params.vaultPackageId}::vault::create_vault`,
      typeArguments: [params.shareType, params.quoteType],
      arguments: [
        initialQuote,
        tx.object(params.treasuryCapId),
        tx.object(params.shareCurrencyId),
        riskParams,
        feeParams,
        navParams,
        tx.pure.address(params.governanceAdmin),
        tx.pure.address(params.emergencyAdmin),
        tx.pure.address(params.creatorAddress),
        tx.pure.address(params.platformTreasury),
        witnessTypeName,
        tx.pure.u64(params.initialPermissions),
        operatorOpt,
        pmId,
        tx.object(CLOCK_OBJECT),
      ],
    });

    return tx;
  }

  /**
   * Crystallize accrued fees (perf + management + entry + exit) and transfer
   * to the vault addresses (creator + platform_treasury) using
   * platform_split_bps.
   *
   * Permissionless — any address may call. Whoever triggers only pays gas;
   * no value flows to the sender. Transfers go to the addresses fixed at
   * `create_vault` (vault.admins.creator + vault.admins.platform_treasury).
   *
   * On-chain cooldown: 24h between crystallizations
   * (MIN_CRYSTALLIZATION_INTERVAL_SECONDS). Aborts with E_TOO_EARLY (code 9)
   * if called sooner.
   *
   * `includeNavRefresh` (default true) adds `update_nav_snapshot` beforehand
   * in the same PTB — useful for a vault WITHOUT positions. For a vault with
   * positions, the NAV refresh requires the separate oracle/predict flow
   * (begin/add_oracle/finalize); in that case pass `false` and refresh NAV
   * in a prior tx.
   */
  static crystallizeFeesTx(params: {
    sender: string;
    vaultPackageId: string;
    shareType: string;
    quoteType: string;
    vaultId: string;
    includeNavRefresh?: boolean;
  }): Transaction {
    const tx = new Transaction();
    tx.setSender(params.sender);

    if (params.includeNavRefresh !== false) {
      tx.moveCall({
        target: `${params.vaultPackageId}::vault::update_nav_snapshot`,
        typeArguments: [params.shareType, params.quoteType],
        arguments: [tx.object(params.vaultId), tx.object(CLOCK_OBJECT)],
      });
    }

    tx.moveCall({
      target: `${params.vaultPackageId}::vault::crystallize_fees`,
      typeArguments: [params.shareType, params.quoteType],
      arguments: [tx.object(params.vaultId), tx.object(CLOCK_OBJECT)],
    });

    return tx;
  }

  /**
   * Extract FeesCrystallized event data from the response. Returns null when
   * the event was not emitted (e.g. cooldown still active, no accrued fees).
   */
  static parseCrystallizedFees(
    res: SuiTransactionBlockResponse,
  ): { totalQuote: bigint; platformShare: bigint; creatorShare: bigint } | null {
    for (const ev of res.events ?? []) {
      if (ev.type.endsWith("::vault::FeesCrystallized")) {
        const p = ev.parsedJson as
          | { total_quote?: string; platform_quote?: string; creator_quote?: string }
          | null
          | undefined;
        if (!p) return null;
        return {
          totalQuote: BigInt(p.total_quote ?? "0"),
          platformShare: BigInt(p.platform_quote ?? "0"),
          creatorShare: BigInt(p.creator_quote ?? "0"),
        };
      }
    }
    return null;
  }

  /**
   * Extract vaultId from the TX 3 response. Returns null when the created
   * object is not found (unexpected shape).
   */
  static parseCreatedVaultId(res: SuiTransactionBlockResponse): string | null {
    for (const change of res.objectChanges ?? []) {
      if (change.type === "created" && "objectType" in change) {
        if (change.objectType.includes("::vault::Vault<")) {
          return change.objectId;
        }
      }
    }
    return null;
  }

  /**
   * Extract complete operational info from the create tx response. Used by
   * the /create flow to populate vault_metadata with the IDs the indexer
   * needs to track the vault (multi-vault refactor).
   *
   * Combines objectChanges (vault_id + vault_package_id derived from
   * objectType) with the VaultCreated event (predict_manager_id +
   * authorized_witness_type). Without all of these fields populated in
   * vault_metadata, the indexer does not snapshot or audit the vault.
   *
   * Returns null on unexpected shape.
   */
  static parseCreatedVault(res: SuiTransactionBlockResponse): {
    vaultId: string;
    vaultPackageId: string;
    predictManagerId: string;
    strategyPackageId: string | null;
    strategyModuleName: string | null;
    shareType: string;
  } | null {
    let vaultId: string | null = null;
    let vaultPackageId: string | null = null;
    let shareType: string | null = null;

    for (const change of res.objectChanges ?? []) {
      if (change.type === "created" && "objectType" in change) {
        if (change.objectType.includes("::vault::Vault<")) {
          vaultId = change.objectId;
          // objectType: "<pkg>::vault::Vault<<share_type>, <quote_type>>"
          const [pkgPart, ...rest] = change.objectType.split("::vault::Vault<");
          vaultPackageId = pkgPart;
          // share_type is the first arg of Vault<P, Q> — split on the
          // unnested comma (Vault<P, Q> has no comma inside P by Move
          // construction).
          const generics = rest.join("::vault::Vault<");
          const closeIdx = generics.lastIndexOf(">");
          if (closeIdx > 0) {
            const inner = generics.slice(0, closeIdx);
            const commaIdx = inner.indexOf(",");
            if (commaIdx > 0) shareType = inner.slice(0, commaIdx).trim();
          }
          break;
        }
      }
    }

    let predictManagerId: string | null = null;
    let authorizedWitnessType: string | null = null;
    for (const ev of res.events ?? []) {
      if (ev.type.endsWith("::vault::VaultCreated")) {
        const p = ev.parsedJson as
          | {
              predict_manager_id?: string;
              authorized_witness_type?: { name?: string } | string;
            }
          | null
          | undefined;
        if (p) {
          if (typeof p.predict_manager_id === "string") {
            predictManagerId = p.predict_manager_id;
          }
          // authorized_witness_type may arrive as a string or as
          // { name: string } depending on how the RPC parses TypeName. We
          // cover both shapes.
          if (typeof p.authorized_witness_type === "string") {
            authorizedWitnessType = p.authorized_witness_type;
          } else if (typeof p.authorized_witness_type?.name === "string") {
            authorizedWitnessType = p.authorized_witness_type.name;
          }
        }
        break;
      }
    }

    if (!vaultId || !vaultPackageId || !predictManagerId || !shareType) {
      return null;
    }

    // authorized_witness_type literal shape: "<pkg>::<module>::<Struct>".
    // If the vault has no strategy, the witness is the vault's own module —
    // we return strategy_package_id/module_name null and let the caller
    // decide.
    let strategyPackageId: string | null = null;
    let strategyModuleName: string | null = null;
    if (authorizedWitnessType) {
      const parts = authorizedWitnessType.split("::");
      if (parts.length >= 3 && parts[0] !== vaultPackageId) {
        strategyPackageId = parts[0].startsWith("0x") ? parts[0] : `0x${parts[0]}`;
        strategyModuleName = parts[1];
      }
    }

    return {
      vaultId,
      vaultPackageId,
      predictManagerId,
      strategyPackageId,
      strategyModuleName,
      shareType,
    };
  }
}
