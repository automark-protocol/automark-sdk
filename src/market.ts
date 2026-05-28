// Market — builder-facing wrapper over Oracle.
//
// "Oracle" is the Predict/Move vocabulary (oracle::spot_price etc.) — we keep
// it at the SDK core for technical accuracy. But for the strategy builder, the
// natural term is "Market" (Polymarket, Hyperliquid, classic options trading).
// This class wraps `Oracle` with naming that matches the builder-facing
// vocabulary, plus an instance-method ergonomic for live price access
// (`market.price()` instead of `Oracle.getSnapshot({id, client})`).
//
// Not a reimplementation — every call delegates. Cost: ~80 lines. Benefit: a
// more direct API in the plugin example without losing the Predict vocabulary
// at the SDK level.

import type { SuiClient } from "@mysten/sui/client";
import {
  Oracle,
  type OracleFetchBase,
  type OracleFindOpts,
  type OracleListOpts,
  type OracleSnapshotOpts,
  type OracleSummary,
} from "./oracle";
import type { SuiNetwork } from "./internal/network";

// On-chain Predict invariant: every SVI oracle has a grid of exactly 100_000
// ticks above minStrike. Strikes outside that range make the Move call abort
// with EInvalidStrike. Used to clamp inside strikeNear.
const ORACLE_STRIKE_GRID_TICKS = 100_000n;

// 365.25 days. Used by `strikeAtSigma` to annualize time-to-expiry —
// matches the convention used everywhere in option pricing.
const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;

// ── Option types ────────────────────────────────────────────────────────────
//
// Each one extends the Oracle opts but adds `client` — when provided, it is
// stored on the Market so that `market.price()` does not need to receive it again.

export interface MarketFindOpts extends OracleFindOpts {
  client?: SuiClient;
  predictPackageId?: string;
}

export interface MarketListOpts extends OracleListOpts {
  client?: SuiClient;
  predictPackageId?: string;
}

export interface MarketByIdOpts extends OracleFetchBase {
  client?: SuiClient;
  predictPackageId?: string;
}

export interface MarketPriceOpts {
  /** Override the client (otherwise uses the one passed at find/list/byId time). */
  client?: SuiClient;
  /** Override the predictPackageId (otherwise uses the network's default). */
  predictPackageId?: string;
}

export interface MarketPrice {
  /** Live spot price in USD, 4 decimals. */
  spotUsd: number;
  /** Live forward price in USD, 4 decimals. Probabilistic center of the SVI. */
  forwardUsd: number;
  /** Spot raw as u64 (scale 1e9) — for calculations without precision loss. */
  spotRaw: bigint;
  /** Forward raw as u64 (scale 1e9). */
  forwardRaw: bigint;
  /**
   * SVI sigma raw as u64 (scale 1e9). Normalize via `Number(sigmaRaw) / 1e9`
   * to obtain a fraction. Cumulative expected move: sigma × sqrt(T) where T is in years.
   */
  sviSigmaRaw: bigint;
  /** Timestamp of the reading. */
  atMs: number;
}

// ── Market class ────────────────────────────────────────────────────────────

export class Market {
  /** Underlying oracle id (this is what mintBinary/mintRange consume). */
  readonly id: string;
  readonly asset: string;
  readonly expiresAtMs: number;
  readonly minStrike: bigint;
  readonly tickSize: bigint;
  readonly status: string;
  readonly activatedAtMs: number | null;

  private constructor(
    summary: OracleSummary,
    private readonly defaults: {
      client?: SuiClient;
      network?: SuiNetwork;
      predictPackageId?: string;
    },
  ) {
    this.id = summary.id;
    this.asset = summary.asset;
    this.expiresAtMs = summary.expiresAtMs;
    this.minStrike = summary.minStrike;
    this.tickSize = summary.tickSize;
    this.status = summary.status;
    this.activatedAtMs = summary.activatedAtMs;
  }

  /**
   * Find a single market by asset + expiry filter. Throws if no candidate
   * matches.
   *
   * @example
   *   const btc = await Market.find({
   *     asset: "BTC",
   *     expiryAfterMs: ctx.now + 5 * 60 * 1000,
   *     client: ctx.suiClient,
   *   });
   */
  static async find(opts: MarketFindOpts): Promise<Market> {
    const summary = await Oracle.findActive(opts);
    return new Market(summary, {
      client: opts.client,
      network: opts.network,
      predictPackageId: opts.predictPackageId,
    });
  }

  /**
   * List all active markets, optionally filtered by asset. Sorted by expiry
   * ascending.
   */
  static async list(opts: MarketListOpts = {}): Promise<Market[]> {
    const summaries = await Oracle.listActive(opts);
    return summaries.map(
      (s) =>
        new Market(s, {
          client: opts.client,
          network: opts.network,
          predictPackageId: opts.predictPackageId,
        }),
    );
  }

  /** Look up a market by id. Returns null if not found in actives. */
  static async byId(
    id: string,
    opts: MarketByIdOpts = {},
  ): Promise<Market | null> {
    const summary = await Oracle.getById(id, opts);
    if (!summary) return null;
    return new Market(summary, {
      client: opts.client,
      network: opts.network,
      predictPackageId: opts.predictPackageId,
    });
  }

  /**
   * Maximum strike allowed on this market's grid: `minStrike + tickSize × 100_000`.
   * Strikes above this make the Move call abort with `EInvalidStrike`.
   */
  get maxStrike(): bigint {
    return this.minStrike + this.tickSize * ORACLE_STRIKE_GRID_TICKS;
  }

  // ── Strike helpers ─────────────────────────────────────────────────────────
  //
  // Builders typically think in terms of target prices ("ATM", "5% above spot",
  // "$67,500 on the chart"). The Predict grid is discrete (tickSize spacing),
  // so any target needs snapping to a valid strike. These helpers encapsulate
  // both the snap and the bps math, accepting either USD (number) or raw
  // (bigint, u64 scale 1e9) as input.

  /**
   * Snap a target price to the nearest valid strike on this market's grid.
   * Accepts USD (e.g. `67_500`) or raw u64 bigint (e.g. `67_500_000_000_000n`).
   * Clamps to `[minStrike, maxStrike]` if out of range.
   *
   * @example
   *   btc.strikeNear(67_500);          // builder saw $67,500 on a chart
   *   btc.strikeNear(p.spotRaw);       // ATM (at-the-money)
   *   btc.strikeNear(p.forwardRaw);    // at the forward
   */
  strikeNear(target: bigint | number): bigint {
    const raw = this.toRaw(target);
    if (raw <= this.minStrike) return this.minStrike;
    const max = this.maxStrike;
    if (raw >= max) return max;
    const ticks = (raw - this.minStrike) / this.tickSize;
    const lower = this.minStrike + ticks * this.tickSize;
    const upper = lower + this.tickSize;
    // Tiebreak rounds up — matches the "round half up" convention.
    return raw - lower < upper - raw ? lower : upper;
  }

  /**
   * Strike at `reference + (pctBps / 10_000) × reference`, snapped to grid.
   * `pctBps` in basis points (300 = 3%, 500 = 5%).
   *
   * @example
   *   btc.strikeAbove(p.forwardRaw, { pctBps: 300 });   // 3% above forward
   *   btc.strikeAbove(p.spotUsd,    { pctBps: 500 });   // 5% above spot (USD input ok)
   */
  strikeAbove(reference: bigint | number, opts: { pctBps: number }): bigint {
    const refRaw = this.toRaw(reference);
    const offset = (refRaw * BigInt(opts.pctBps)) / 10_000n;
    return this.strikeNear(refRaw + offset);
  }

  /**
   * Strike at `reference - (pctBps / 10_000) × reference`, snapped to grid.
   * `pctBps` in basis points (300 = 3%, 500 = 5%).
   *
   * @example
   *   btc.strikeBelow(p.spotRaw, { pctBps: 500 });  // 5% below spot
   */
  strikeBelow(reference: bigint | number, opts: { pctBps: number }): bigint {
    const refRaw = this.toRaw(reference);
    const offset = (refRaw * BigInt(opts.pctBps)) / 10_000n;
    return this.strikeNear(refRaw - offset);
  }

  /**
   * Strike at a probabilistic distance of `k × σ × √T` from the forward,
   * snapped to grid. Uses the SVI sigma from the live snapshot and the
   * time-to-expiry of this market.
   *
   * Builder mental model: instead of "+3% above forward" (fixed pct), think
   * "+1σ above forward, accounting for how much time is left before this
   * market expires". A 1σ move with 1 day to expiry is a smaller absolute
   * distance than a 1σ move with 30 days to expiry — this helper does that
   * sqrt(time) scaling for you.
   *
   * If T ≤ 0 (already expired) or σ is 0 (degenerate), returns ATM
   * (`strikeNear(forward)`) instead of throwing — defensive default that
   * mirrors how the strike grid would clamp anyway.
   *
   * `atMs` defaults to `Date.now()`; pass it explicitly when called from a
   * plugin tick (use `ctx.now` so the math matches the tick's logical time).
   *
   * @example
   *   const p = await btc.price();
   *   const upper = btc.strikeAtSigma(p, { k: 1, direction: "up",   atMs: ctx.now });
   *   const lower = btc.strikeAtSigma(p, { k: 1, direction: "down", atMs: ctx.now });
   */
  strikeAtSigma(
    snap: { forwardRaw: bigint; sviSigmaRaw: bigint },
    opts: { k: number; direction: "up" | "down"; atMs?: number },
  ): bigint {
    const now = opts.atMs ?? Date.now();
    const msToExpiry = this.expiresAtMs - now;
    if (msToExpiry <= 0 || snap.sviSigmaRaw === 0n) {
      return this.strikeNear(snap.forwardRaw);
    }
    const tYears = msToExpiry / MS_PER_YEAR;
    const sigma = Number(snap.sviSigmaRaw) / 1e9;
    // moveFrac is a small float; scale by 1e9 + BigInt to keep precision
    // when multiplying by forwardRaw (which itself is u64 scale 1e9).
    const moveFrac = opts.k * sigma * Math.sqrt(tYears);
    const moveScaled = BigInt(Math.round(moveFrac * 1e9));
    const offset = (snap.forwardRaw * moveScaled) / 1_000_000_000n;
    const target =
      opts.direction === "up"
        ? snap.forwardRaw + offset
        : snap.forwardRaw - offset;
    return this.strikeNear(target);
  }

  /** USD number → raw u64 (scale 1e9). Round-trip safe for values ≤ 9 decimal digits. */
  private toRaw(target: bigint | number): bigint {
    if (typeof target === "bigint") return target;
    return BigInt(Math.round(target * 1e9));
  }

  /**
   * Read live spot / forward / SVI sigma from this market via on-chain
   * DevInspect. Requires a SuiClient — either passed here or supplied to
   * find/list/byId (preferred).
   *
   * One read-only RPC, ~200-400ms typical, no gas.
   *
   * @example
   *   const btc = await Market.find({ asset: "BTC", client: ctx.suiClient, ... });
   *   const p = await btc.price();
   *   ctx.logger.info("market", { spot: p.spotUsd, forward: p.forwardUsd });
   */
  async price(opts: MarketPriceOpts = {}): Promise<MarketPrice> {
    const client = opts.client ?? this.defaults.client;
    if (!client) {
      throw new Error(
        "Market.price: SuiClient missing. Pass it to Market.find({client}) or to market.price({client}).",
      );
    }
    const snapshotOpts: OracleSnapshotOpts = {
      id: this.id,
      client,
      network: this.defaults.network,
      predictPackageId: opts.predictPackageId ?? this.defaults.predictPackageId,
    };
    const snap = await Oracle.getSnapshot(snapshotOpts);
    return {
      spotUsd: snap.spotUsd,
      forwardUsd: snap.forwardUsd,
      spotRaw: snap.spotRaw,
      forwardRaw: snap.forwardRaw,
      sviSigmaRaw: snap.sviSigmaRaw,
      atMs: snap.atMs,
    };
  }
}
