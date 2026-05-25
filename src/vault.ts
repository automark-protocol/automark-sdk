// Vault — primary API for the Automark vault primitive on Sui.
//
// Provides:
//   - Read access to vault state (Vault.fetch + getters)
//   - Tx builders that append moveCalls to an existing Transaction (PTB-friendly)
//   - Static helpers for the multi-step creation flow
//
// The SDK never signs or submits — it builds Transactions; consumers pass
// them to a wallet (dapp-kit / Suiet / etc) for signing.

import type { SuiClient, SuiTransactionBlockResponse } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64 } from "@mysten/sui/utils";
import { readVaultState } from "./internal/onchain-reader";
import type {
  VaultState,
  MarketKey,
  RangeKey,
  NavParams,
} from "./internal/onchain-types";
import type { RiskParams, FeeParams, NavParamsInput } from "./types";

const CLOCK_OBJECT = "0x6";
// Shared CoinRegistry — fixed address in the Sui framework.
const COIN_REGISTRY_OBJECT = "0x000000000000000000000000000000000000000000000000000000000000000c";

// Defensive cap for the `refreshNavSnapshot` path with positions. Each oracle
// costs 1 moveCall plus key iteration plus on-chain reads. Above this number,
// split into multiple PTBs or batch manually to stay within gas budget.
const MAX_ORACLES_PER_REFRESH = 10;

// ─────────────────────────────────────────────────────────────────────────────
// Creation-flow types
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
  // Format: `${packageId}::${moduleName}::${structName}`.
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
  // Currency<P> shared object — required by create_vault to validate
  // decimals/symbol/treasury_cap_id on-chain.
  shareCurrencyId: string;

  // Authorized witness type that strategies must present.
  witnessType: string;

  // Initial quote: must be > 0. SDK splits from an existing coin.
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
 * Parses `${pkg}::vault::Vault<P, Q>` → { packageId, shareType, quoteType }.
 * Generics may contain nested `::` (e.g. `0xabc::module::Struct<0xdef::x::Y>`),
 * so the middle split respects bracket depth.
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
   * Reads the vault state on-chain and returns a ready-to-use instance.
   * Captures packageId + shareType + quoteType from the objectType — these
   * never change over the vault's lifetime, so they stay immutable on the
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
   * Re-reads the on-chain state and updates in-place. Use after a tx that
   * mutates the vault. Does not re-fetch the type — it does not change.
   */
  async refresh(opts: { suiClient: SuiClient }): Promise<void> {
    this.state = await readVaultState(opts.suiClient, this.id);
  }

  // ─── Instance methods — tx builders ────────────────────────────────────────

  /**
   * Appends `crystallize_fees` (and optionally a NAV refresh beforehand) to
   * an existing PTB. Permissionless — any address may call.
   *
   * Typical usage:
   *   const vault = await Vault.fetch(vaultId, { suiClient });
   *   const tx = new Transaction();
   *   vault.crystallizeFees(tx, { refs: { predictPackageId, predictObjectId } });
   *   await signAndExecute({ transaction: tx });
   *
   * `includeNavRefresh` (default `true`) prepends `refreshNavSnapshot`, which
   * auto-selects between the simple path and the builder path. If the vault
   * has positions and `includeNavRefresh` is true, `refs` is required.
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

  // ─── NAV snapshot refresh ──────────────────────────────────────────────────
  //
  // Move exposes 2 paths to refresh `vault.last_snapshot`:
  //
  //   1. update_nav_snapshot               — only works with 0 open positions
  //   2. begin + N×add_oracle + finalize   — hot-potato builder for MtM with
  //                                          positions, 1 add per unique oracle
  //
  // `refreshNavSnapshot` is preferred: it reads `uniqueOracleIds` and picks
  // the path. `updateNavSnapshot` stays public as an explicit shortcut for
  // callers that know there are no positions.

  /**
   * Refreshes the NAV snapshot, automatically picking between the simple path
   * (`update_nav_snapshot`, 1 moveCall) and the with-positions path
   * (`begin_nav_snapshot` + N×`add_oracle_to_snapshot` + `finalize_nav_snapshot`,
   * 2+N moveCalls where N = `uniqueOracleIds.length`).
   *
   * Preconditions the caller must validate (not checked here):
   *   - `elapsed >= snapshot_interval_seconds` (otherwise aborts E_SNAPSHOT_TOO_EARLY)
   *   - vault is not paused
   *
   * @param tx Destination Transaction (mutated in place)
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
   * has elapsed. On a vault with positions it aborts with E_INVALID_PARAM.
   *
   * **Prefer `refreshNavSnapshot`** which picks the right path automatically.
   * Kept public for callers that know there are no positions.
   */
  updateNavSnapshot(tx: Transaction): void {
    tx.moveCall({
      target: `${this.packageId}::vault::update_nav_snapshot`,
      typeArguments: [this.shareType, this.quoteType],
      arguments: [tx.object(this.id), tx.object(CLOCK_OBJECT)],
    });
  }

  // Private helpers — mirror the Move hot-potato builder.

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

  // ─── Trading: mint binary / range via strategy template wrapper ────────────
  //
  // Calls `${strategyPkg}::strategy::mint_{binary,range}`, which internally
  // builds the Witness {} and delegates to vault::execute_predict_mint_*.
  //
  // Pre-checks the caller should validate client-side before the tx:
  //   - vault.paused === false
  //   - vault.strategyPaused === false
  //   - vault.predictManagerId !== null
  //   - amount does not exceed max_position_bps × NAV (E_POSITION_TOO_LARGE)
  //   - aggregate exposure does not exceed max_aggregate_exposure_bps
  //     (E_EXPOSURE_LIMIT_EXCEEDED)

  /**
   * Mints a binary position via the strategy template wrapper. Appends a
   * moveCall to the existing `tx`; does not submit.
   */
  mintBinary(
    tx: Transaction,
    params: {
      /** Package ID of the strategy template authorized by this vault. */
      strategyPackageId: string;
      /** Module name of the strategy template (default "strategy"). */
      strategyModule?: string;
      /** Package ID of the Predict module. */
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
   * Mints a range position. lower/higher strikes in 1e9 scale.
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

  // ─── PM custody (mint/redeem siblings) ─────────────────────────────────────
  //
  // Binary/range mint pulls from PM.balance; redeem deposits back to it. The
  // vault must fund the PM before minting and bring proceeds back after
  // redeeming — otherwise capital sits idle in the PM, excluded from the NAV
  // snapshot.
  //
  // Convention: bundle `pm_deposit + mint` in the same PTB (Sui atomicity),
  // and `redeem + pm_withdraw` in the closing PTB.

  /**
   * Moves `amount` (raw quote, e.g. dUSDC × 1e6) from vault.quote_balance →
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
   * Moves `amount` from PredictManager.balance → vault.quote_balance. Call
   * after redeemBinary/redeemRange to bring proceeds back into the vault.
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

  /**
   * Parses `authorizedWitnessType` (format `${pkg}::${module}::${struct}`)
   * to extract the package + module of the vault's strategy template. Useful
   * to call `mintBinary` / `mintRange` without hardcoding values.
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

  /**
   * Deterministic list (deduplicated, sorted) of oracle IDs referenced by
   * `tracked_market_keys` + `tracked_range_keys`. Empty = vault has no
   * positions.
   *
   * Used by `refreshNavSnapshot` to choose between the simple path and the
   * builder path, and to enumerate unique oracles in the with-positions path
   * (1 `add_oracle_to_snapshot` per oracle, not per key — Move iterates the
   * keys for each oracle internally).
   */
  get uniqueOracleIds(): string[] {
    const set = new Set<string>();
    for (const k of this.state.tracked_market_keys) set.add(k.oracle_id);
    for (const k of this.state.tracked_range_keys) set.add(k.oracle_id);
    return [...set].sort();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Creation flow
  //
  // 3 sequential transactions (each one signed by the user via wallet):
  //   1. publishShareTokenTx          → publishes the package defining Coin<P>
  //   2. finalizeShareRegistrationTx  → promotes Currency<P> to shared
  //   3. create                       → predict::create_manager + vault::create_vault (atomic)
  //
  // The SDK provides builders + parsers. The app orchestrates the sequence.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Publishes the share-token package (creates Coin<P> + Currency<P> +
   * TreasuryCap).
   *
   * `modules`/`dependencies` come from compiling a share-token template
   * (whatever tool you use to author it). After executing this tx, call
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
   * Extracts IDs from the share-token publish response.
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
   * Publishes a strategy-module package (witness + public wrappers). Call
   * `parsePublishedStrategy` on the response to extract packageId +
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
   * Extracts packageId + witnessType from the strategy publish response.
   * `witnessType` is ready to pass into `create_vault`.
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
   * Finalizes Currency registration in coin_registry (promotes to shared).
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
   * Creates the PredictManager + Vault in a single atomic tx.
   *
   * After executing, use `parseCreatedVaultId` (or `parseCreatedVault` for a
   * full breakdown) on the response.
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

    // Step 5: split the initial quote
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
   * Standalone Transaction that crystallizes accrued fees (perf + management +
   * entry + exit) and transfers them to the vault addresses (creator +
   * platform_treasury) using platform_split_bps.
   *
   * Permissionless — any address may call. Whoever triggers only pays gas;
   * no value flows to the sender.
   *
   * On-chain cooldown: 24h between crystallizations (aborts with E_TOO_EARLY
   * if called sooner).
   *
   * `includeNavRefresh` (default true) prepends `update_nav_snapshot` in the
   * same PTB — useful for vaults WITHOUT positions. For vaults with
   * positions, the NAV refresh requires the separate oracle flow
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
   * Extracts FeesCrystallized event data from the response. Returns null
   * when the event was not emitted (e.g. cooldown still active, no accrued
   * fees).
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
   * Extracts the vault ID from the create-tx response. Returns null when no
   * matching object is found.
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
   * Extracts the full operational info from the create-tx response. Combines
   * objectChanges (vault_id + vault_package_id derived from objectType) with
   * the VaultCreated event (predict_manager_id + authorized_witness_type +
   * inferred strategy package/module).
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
          // unnested comma (P has no comma by Move construction).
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
          // { name: string } depending on how the RPC parses TypeName.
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
    // If the vault has no external strategy, the witness lives in the
    // vault's own module — return null for strategy fields in that case.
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
