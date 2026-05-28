// Oracle discovery — wrapper for the Mysten predict-server REST endpoint.
//
// Why this lib exists:
//   `oracleId` in Predict is a unique object::ID per (underlying_asset, expiry).
//   It is not derivable from "BTC" alone — multiple BTC oracles are active
//   simultaneously (each with a different expiry). The full list is only
//   reachable via `predict-server.<network>.mystenlabs.com/oracles`.
//
// Without this helper, builders would have to reimplement HTTP fetch + parse +
// pick strategy. This helper centralizes it so mintBinary/mintRange can consume
// an `oracle.id` instead of a hardcoded hex string.
//
// Usage:
//   const oracle = await Oracle.findActive({ asset: "BTC", expiryAfterMs: ctx.now + 5*60_000 });
//   tx.mintBinary({ oracleId: oracle.id, strike: oracle.minStrike + oracle.tickSize * 100n, ... });

import type { SuiClient } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import { devInspect, pickU64 } from "./internal/sui";
import {
  getDefaultPredictServerUrl,
  getNetworkConfig,
  type SuiNetwork,
} from "./internal/network";

import { usdFromRaw } from "./math";

// ── Public types ────────────────────────────────────────────────────────────

export interface OracleSummary {
  /** Shared object ID of the SVI oracle (pass directly to mintBinary/mintRange). */
  id: string;
  /** ID of the Predict instance that registered this oracle. */
  predictId: string;
  /** Underlying asset (e.g. "BTC", "ETH"). */
  asset: string;
  /** Expiry as ms epoch. After this, the oracle does not accept mint. */
  expiresAtMs: number;
  /** "active" while the trade is open; "settled" after settle; other upstream states pass through. */
  status: "active" | "settled" | string;
  /** When the oracle transitioned from "pending" to "active". null if not yet activated. */
  activatedAtMs: number | null;
  /** Minimum accepted strike (scale 1e9). */
  minStrike: bigint;
  /** Granularity of the strike grid (scale 1e9). */
  tickSize: bigint;
}

export interface OracleFetchBase {
  /** Network used to resolve the default predictServerUrl. Default: "testnet". */
  network?: SuiNetwork;
  /** Override the predict-server endpoint. */
  predictServerUrl?: string;
  /** External AbortSignal (caller controls timeout/cancel). */
  signal?: AbortSignal;
}

/**
 * Time-based filters. All optional; combine as needed:
 *   - `expiryAfterMs`     — floor: only markets with expiresAtMs > value
 *   - `expiringWithinMs`  — ceiling relative to now: expiresAtMs ≤ now + value
 *   - `expiringBetweenMs` — absolute [from, to] range (mutex w/ expiringWithinMs)
 *
 * Use the `days/hours/minutes/seconds` helpers from `@automark/sdk/duration`
 * to express durations clearly.
 */
export interface OracleTimeFilters {
  expiryAfterMs?: number;
  expiringWithinMs?: number;
  expiringBetweenMs?: [number, number];
}

export interface OracleListOpts extends OracleFetchBase, OracleTimeFilters {
  /** Case-insensitive filter by underlying_asset. */
  asset?: string;
}

export interface OracleFindOpts extends OracleFetchBase, OracleTimeFilters {
  /** Underlying asset (required). Case-insensitive. */
  asset: string;
  /**
   * Pick strategy when there are multiple candidates:
   *   "nearest"   — closest expiry (default; typical for short ladders)
   *   "furthest"  — farthest expiry (useful for long positions)
   */
  pick?: "nearest" | "furthest";
}

export interface OracleSnapshotOpts {
  /** Oracle shared object ID (what `Oracle.findActive` returns as `.id`). */
  id: string;
  /** Sui client used for on-chain DevInspect. */
  client: SuiClient;
  /** Network used to resolve the default predictPackageId. Default: "testnet". */
  network?: SuiNetwork;
  /** Override the predictPackageId (point to a fork or custom Predict version). */
  predictPackageId?: string;
}

export interface OracleSnapshot {
  /** Echo of the oracle id (convenience for batch correlation). */
  id: string;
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
   * Useful for anchoring strikes at ±kσ probabilistic levels (±1σ ≈ 16¢/84¢).
   */
  sviSigmaRaw: bigint;
  /** Date.now() at the moment of reading. */
  atMs: number;
}

// ── Internal ────────────────────────────────────────────────────────────────

interface UpstreamOracle {
  predict_id: string;
  oracle_id: string;
  underlying_asset: string;
  expiry: number;
  status: string;
  activated_at: number | null;
  min_strike: number;
  tick_size: number;
}

const FETCH_TIMEOUT_MS = 5_000;

async function fetchOracles(
  serverUrl: string,
  query: string,
  externalSignal?: AbortSignal,
): Promise<UpstreamOracle[]> {
  // If the caller passed an AbortSignal we honor it. Otherwise we create an internal timeout.
  const internalCtrl = externalSignal ? null : new AbortController();
  const timeoutId = internalCtrl
    ? setTimeout(() => internalCtrl.abort(), FETCH_TIMEOUT_MS)
    : null;
  try {
    const res = await fetch(`${serverUrl}/oracles${query}`, {
      signal: externalSignal ?? internalCtrl?.signal,
    });
    if (!res.ok) {
      throw new Error(`Oracle: predict-server ${res.status}`);
    }
    return (await res.json()) as UpstreamOracle[];
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function toSummary(u: UpstreamOracle): OracleSummary {
  return {
    id: u.oracle_id,
    predictId: u.predict_id,
    asset: u.underlying_asset,
    expiresAtMs: u.expiry,
    status: u.status,
    activatedAtMs: u.activated_at,
    minStrike: BigInt(u.min_strike),
    tickSize: BigInt(u.tick_size),
  };
}

function resolveServerUrl(opts: OracleFetchBase): string {
  if (opts.predictServerUrl) return opts.predictServerUrl;
  return getDefaultPredictServerUrl(opts.network ?? "testnet");
}

function validateTimeFilters(opts: OracleTimeFilters): void {
  if (
    opts.expiringWithinMs !== undefined &&
    opts.expiringBetweenMs !== undefined
  ) {
    throw new Error(
      "Oracle filters: expiringWithinMs and expiringBetweenMs are mutually exclusive — pick one.",
    );
  }
  if (opts.expiringWithinMs !== undefined && opts.expiringWithinMs <= 0) {
    throw new Error("Oracle filters: expiringWithinMs must be > 0");
  }
  if (opts.expiringBetweenMs !== undefined) {
    const [from, to] = opts.expiringBetweenMs;
    if (from >= to) {
      throw new Error(
        `Oracle filters: expiringBetweenMs[0] (${from}) must be < expiringBetweenMs[1] (${to})`,
      );
    }
  }
}

function applyFilters(
  summaries: OracleSummary[],
  opts: OracleListOpts,
  nowMs: number,
): OracleSummary[] {
  let out = summaries;
  if (opts.asset) {
    const lower = opts.asset.toLowerCase();
    out = out.filter((o) => o.asset.toLowerCase() === lower);
  }
  if (opts.expiryAfterMs !== undefined) {
    out = out.filter((o) => o.expiresAtMs > opts.expiryAfterMs!);
  }
  if (opts.expiringWithinMs !== undefined) {
    const ceiling = nowMs + opts.expiringWithinMs;
    out = out.filter((o) => o.expiresAtMs <= ceiling);
  }
  if (opts.expiringBetweenMs !== undefined) {
    const [from, to] = opts.expiringBetweenMs;
    out = out.filter((o) => o.expiresAtMs >= from && o.expiresAtMs <= to);
  }
  return out;
}

// ── Public API ──────────────────────────────────────────────────────────────

export class Oracle {
  /**
   * Lists all oracles with status `active`, optionally filtered by asset.
   * Result is sorted by ascending expiry.
   */
  static async listActive(opts: OracleListOpts = {}): Promise<OracleSummary[]> {
    validateTimeFilters(opts);
    const url = resolveServerUrl(opts);
    const upstream = await fetchOracles(url, "?status=active", opts.signal);
    const summaries = upstream.map(toSummary);
    const filtered = applyFilters(summaries, opts, Date.now());
    return filtered.sort((a, b) => a.expiresAtMs - b.expiresAtMs);
  }

  /**
   * Returns a single oracle by asset + criteria. Throws if no candidate is eligible.
   *
   * @throws Error when no active oracle matches `asset` and `expiry > expiryAfterMs`.
   */
  static async findActive(opts: OracleFindOpts): Promise<OracleSummary> {
    // listActive applies ALL filters (asset + time) and validates combinations
    const eligible = await Oracle.listActive(opts);
    // Implicit floor: findActive always requires a future expiry (Date.now())
    // unless the caller passed an explicit expiryAfterMs.
    const filtered =
      opts.expiryAfterMs !== undefined
        ? eligible
        : eligible.filter((o) => o.expiresAtMs > Date.now());
    if (filtered.length === 0) {
      throw new Error(
        `Oracle.findActive: no active oracle for "${opts.asset}" matching the time filters`,
      );
    }
    // listActive already returns sorted by ascending expiry
    return opts.pick === "furthest"
      ? filtered[filtered.length - 1]!
      : filtered[0]!;
  }

  /**
   * Looks up an oracle by id (case-insensitive). Implemented via listActive +
   * find because predict-server does not expose GET /oracles/:id.
   *
   * Returns null if the id is not in the active set.
   */
  static async getById(
    id: string,
    opts: OracleFetchBase = {},
  ): Promise<OracleSummary | null> {
    const all = await Oracle.listActive(opts);
    const lower = id.toLowerCase();
    return all.find((o) => o.id.toLowerCase() === lower) ?? null;
  }

  /**
   * Live oracle snapshot: spot, forward, SVI sigma — read directly on-chain
   * via DevInspect (1 PTB with 4 chained moveCalls). Does not go through
   * predict-server and does not cache (caller decides on caching if needed).
   *
   * Use it to build strategies that depend on the current price:
   *   const snap = await Oracle.getSnapshot({ id: oracle.id, client: ctx.suiClient });
   *   console.log(`BTC at ${snap.spotUsd}, forward ${snap.forwardUsd}`);
   *
   * Cost: 1 RPC (DevInspect read-only, gasless). Typical latency ~200-400ms.
   */
  static async getSnapshot(opts: OracleSnapshotOpts): Promise<OracleSnapshot> {
    const pkg =
      opts.predictPackageId ??
      getNetworkConfig(opts.network ?? "testnet").predictPackageId;

    const tx = new Transaction();
    tx.moveCall({
      target: `${pkg}::oracle::spot_price`,
      arguments: [tx.object(opts.id)],
    });
    tx.moveCall({
      target: `${pkg}::oracle::forward_price`,
      arguments: [tx.object(opts.id)],
    });
    const sviResult = tx.moveCall({
      target: `${pkg}::oracle::svi`,
      arguments: [tx.object(opts.id)],
    });
    tx.moveCall({
      target: `${pkg}::oracle::svi_sigma`,
      arguments: [sviResult],
    });

    const result = await devInspect(opts.client, tx);
    if (result.error) {
      throw new Error(`Oracle.getSnapshot: ${result.error}`);
    }
    const spotRaw = pickU64(result, 0, 0);
    const forwardRaw = pickU64(result, 1, 0);
    const sviSigmaRaw = pickU64(result, 3, 0);

    return {
      id: opts.id,
      spotUsd: usdFromRaw(spotRaw),
      forwardUsd: usdFromRaw(forwardRaw),
      spotRaw,
      forwardRaw,
      sviSigmaRaw,
      atMs: Date.now(),
    };
  }
}
