// Numeric helpers for plugins — small utilities that don't deserve their own
// module but get repeated across builder code. Two groups:
//
//   1. bigint math (min/max/clamp) — JS doesn't ship these for bigint, so
//      every plugin sizing trade reinvents `a < b ? a : b`. Bug magnets.
//   2. USD ↔ raw u64 conversion at the oracle price scale (1e9). Oracle
//      already exposes spotUsd/forwardUsd but plugins doing custom math on
//      strikes still need to flip between display and raw.
//
// Both kept here (rather than in oracle/market) because they're scalar
// utilities, not domain logic — a plugin may convert raw values from any
// source (config, db, custom feed).
//
// Scale convention: 1 USD = 1_000_000_000 raw (same as the oracle and as
// the Move strikes everywhere in Predict).
export const USD_SCALE_RAW = 1_000_000_000n;
const USD_SCALE_NUMBER = 1e9;

// ── bigint comparison helpers ──────────────────────────────────────────────

/** `a < b ? a : b` for bigints. */
export function bigintMin(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** `a > b ? a : b` for bigints. */
export function bigintMax(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/**
 * Clamp `value` to `[min, max]`. Throws if `min > max` — the contract is
 * "min and max are a valid range", a swapped pair is almost always a bug
 * (e.g. swapped args). Silent return would mask it.
 */
export function bigintClamp(value: bigint, min: bigint, max: bigint): bigint {
  if (min > max) {
    throw new Error(`bigintClamp: min (${min}) > max (${max})`);
  }
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

// ── USD ↔ raw conversion ──────────────────────────────────────────────────
//
// Domain note: the oracle's spot/forward/strike are u64 in scale 1e9. A
// plugin that, say, reads a price from an external API as a number ($67_500)
// and wants to compare to a raw strike must convert. These helpers make the
// conversion explicit so the unit confusion that bit other folks doesn't
// repeat here.

/**
 * Convert raw u64 (scale 1e9) to a USD number with 4-decimal precision.
 * Result is a regular `number`, suitable for logging and display — NOT for
 * round-tripping back to raw without re-`usdToRaw`-ing.
 *
 * @example
 *   usdFromRaw(67_500_000_000_000n)   // 67500
 *   usdFromRaw(67_500_500_000_000n)   // 67500.5
 */
export function usdFromRaw(raw: bigint): number {
  return Number((raw * 10_000n) / USD_SCALE_RAW) / 10_000;
}

/**
 * Convert a USD number to raw u64 (scale 1e9). Safe for ≤ 9 fractional
 * decimal digits in the input — anything past that is rounded away (we go
 * through `Math.round`, not `Math.trunc`, to avoid one-ulp surprises on
 * floats like `0.1 + 0.2`).
 *
 * @example
 *   usdToRaw(67_500)        // 67_500_000_000_000n
 *   usdToRaw(67_500.5)      // 67_500_500_000_000n
 */
export function usdToRaw(usd: number): bigint {
  return BigInt(Math.round(usd * USD_SCALE_NUMBER));
}
