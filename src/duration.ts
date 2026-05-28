// Duration helpers — convert human units to milliseconds.
//
// JS uses ms throughout (Date.now(), setTimeout, ctx.now in plugins). Writing
// `7 * 24 * 3600 * 1000` for "7 days" is error-prone — easy to miss a factor
// or get seconds/ms confused. These helpers express intent and prevent typos.
//
// Returns `number` (not bigint) — fits any reasonable duration in safe int
// range. `seconds(Number.MAX_SAFE_INTEGER / 1000)` covers ~285_000 years.
//
// Usage:
//   import { days, hours, minutes, seconds } from "@automark/sdk/duration";
//   await ctx.state.setWithTTL("ban", 1, hours(2));
//   await Market.list({ asset: "BTC", expiringWithinMs: days(7), client });

const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/** N seconds in ms. Accepts integer or fraction (e.g. `seconds(0.5)` = 500). */
export function seconds(n: number): number {
  return n * MS_PER_SECOND;
}

/** N minutes in ms. */
export function minutes(n: number): number {
  return n * MS_PER_MINUTE;
}

/** N hours in ms. */
export function hours(n: number): number {
  return n * MS_PER_HOUR;
}

/** N days in ms (24h × 60min × 60s × 1000ms). */
export function days(n: number): number {
  return n * MS_PER_DAY;
}
