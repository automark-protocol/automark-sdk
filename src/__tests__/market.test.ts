import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Market } from "../market";
import type { OracleSummary } from "../oracle";
import type { SuiNetwork } from "../network";

// Market.find is private — for unit tests of pure math (strikeNear/Above/
// Below, maxStrike), we bypass the private constructor via cast. Same
// pattern as vault-nav-snapshot.test.ts.
const MarketAny = Market as unknown as new (
  summary: OracleSummary,
  defaults: { network?: SuiNetwork },
) => Market;

// Realistic-ish BTC market: floor at $50,000, tick = $100
const ONE_USD = 1_000_000_000n;
const FIFTY_K_USD = 50_000n * ONE_USD;
const HUNDRED_USD = 100n * ONE_USD;

function mkMarket(): Market {
  const summary: OracleSummary = {
    id: "0xabc",
    predictId: "0xdef",
    asset: "BTC",
    expiresAtMs: 0,
    status: "active",
    activatedAtMs: null,
    minStrike: FIFTY_K_USD,
    tickSize: HUNDRED_USD,
  };
  return new MarketAny(summary, { network: "testnet" });
}

describe("Market.maxStrike", () => {
  test("equals minStrike + tickSize * 100_000", () => {
    const m = mkMarket();
    // 50_000 + 100 * 100_000 = 10_050_000 USD
    const expected = FIFTY_K_USD + HUNDRED_USD * 100_000n;
    assert.equal(m.maxStrike, expected);
  });
});

describe("Market.strikeNear", () => {
  test("accepts bigint raw input", () => {
    const m = mkMarket();
    // exactly on a tick (minStrike + 5 ticks)
    const onTick = FIFTY_K_USD + HUNDRED_USD * 5n;
    assert.equal(m.strikeNear(onTick), onTick);
  });

  test("accepts USD number input and converts to raw", () => {
    const m = mkMarket();
    // $55,000 → 55,000 * 1e9 raw; minStrike=50k, tickSize=100 → 50 ticks
    const expected = FIFTY_K_USD + HUNDRED_USD * 50n;
    assert.equal(m.strikeNear(55_000), expected);
  });

  test("rounds to nearest tick (lower)", () => {
    const m = mkMarket();
    // 50_030 USD is 30 USD into the [50_000, 50_100] tick → snaps to 50_000
    assert.equal(m.strikeNear(50_030), FIFTY_K_USD);
  });

  test("rounds to nearest tick (upper)", () => {
    const m = mkMarket();
    // 50_070 USD is 70 USD into the [50_000, 50_100] tick → snaps to 50_100
    assert.equal(m.strikeNear(50_070), FIFTY_K_USD + HUNDRED_USD);
  });

  test("tiebreak rounds up (midpoint)", () => {
    const m = mkMarket();
    // exactly 50_050 USD — equidistant; helper rounds half up
    assert.equal(m.strikeNear(50_050), FIFTY_K_USD + HUNDRED_USD);
  });

  test("clamps to minStrike when target below floor", () => {
    const m = mkMarket();
    assert.equal(m.strikeNear(10_000), FIFTY_K_USD);
    assert.equal(m.strikeNear(0n), FIFTY_K_USD);
  });

  test("clamps to maxStrike when target above ceiling", () => {
    const m = mkMarket();
    const huge = 999_999_999_999_999_999_999n;
    assert.equal(m.strikeNear(huge), m.maxStrike);
  });
});

describe("Market.strikeAbove", () => {
  test("places strike N bps above reference, snapped", () => {
    const m = mkMarket();
    // ref = 60_000 USD, +300 bps = +3% = 61_800 USD → exact tick (18 ticks above 60k baseline)
    const ref = 60_000n * ONE_USD;
    const expected = m.strikeNear(ref + (ref * 300n) / 10_000n);
    assert.equal(m.strikeAbove(ref, { pctBps: 300 }), expected);
  });

  test("pctBps=0 returns reference snapped", () => {
    const m = mkMarket();
    const ref = 60_000n * ONE_USD;
    assert.equal(m.strikeAbove(ref, { pctBps: 0 }), m.strikeNear(ref));
  });

  test("accepts USD number reference", () => {
    const m = mkMarket();
    // ref = $60,000, +3% = $61,800
    const fromUsd = m.strikeAbove(60_000, { pctBps: 300 });
    const fromRaw = m.strikeAbove(60_000n * ONE_USD, { pctBps: 300 });
    assert.equal(fromUsd, fromRaw);
  });
});

describe("Market.strikeBelow", () => {
  test("places strike N bps below reference, snapped", () => {
    const m = mkMarket();
    const ref = 60_000n * ONE_USD;
    const expected = m.strikeNear(ref - (ref * 500n) / 10_000n);
    assert.equal(m.strikeBelow(ref, { pctBps: 500 }), expected);
  });

  test("does not underflow below minStrike (clamps)", () => {
    const m = mkMarket();
    const ref = FIFTY_K_USD;   // == minStrike
    // -100 bps would put us under the floor → clamped
    assert.equal(m.strikeBelow(ref, { pctBps: 100 }), FIFTY_K_USD);
  });
});

describe("Market.price guard", () => {
  test("throws when no SuiClient supplied", async () => {
    const m = mkMarket();
    await assert.rejects(m.price(), /SuiClient missing/);
  });
});

describe("Market.strikeAtSigma", () => {
  // Same BTC-shaped market but with a real expiry so we can vary
  // time-to-expiry across tests.
  function mkMarketExpiring(expiresAtMs: number): Market {
    const summary: OracleSummary = {
      id: "0xabc",
      predictId: "0xdef",
      asset: "BTC",
      expiresAtMs,
      status: "active",
      activatedAtMs: null,
      minStrike: FIFTY_K_USD,
      tickSize: HUNDRED_USD,
    };
    return new MarketAny(summary, { network: "testnet" });
  }

  const FORWARD = 67_500n * ONE_USD;
  // σ = 0.8 (80% annualized) — typical for crypto
  const SIGMA_RAW = 800_000_000n;

  test("at expiry (T=0) returns ATM (forward snapped)", () => {
    const m = mkMarketExpiring(1_000);
    const result = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1, direction: "up", atMs: 1_000 },
    );
    assert.equal(result, m.strikeNear(FORWARD));
  });

  test("past expiry returns ATM", () => {
    const m = mkMarketExpiring(1_000);
    const result = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1, direction: "up", atMs: 2_000 },
    );
    assert.equal(result, m.strikeNear(FORWARD));
  });

  test("σ=0 (degenerate oracle) returns ATM", () => {
    const m = mkMarketExpiring(Date.now() + 86_400_000);
    const result = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: 0n },
      { k: 1, direction: "up" },
    );
    assert.equal(result, m.strikeNear(FORWARD));
  });

  test("up direction places strike above forward", () => {
    const now = 1_700_000_000_000;
    const oneWeek = 7 * 86_400 * 1000;
    const m = mkMarketExpiring(now + oneWeek);
    const result = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1, direction: "up", atMs: now },
    );
    assert.ok(result > FORWARD, "expected up strike to be > forward");
  });

  test("down direction places strike below forward", () => {
    const now = 1_700_000_000_000;
    const oneWeek = 7 * 86_400 * 1000;
    const m = mkMarketExpiring(now + oneWeek);
    const result = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1, direction: "down", atMs: now },
    );
    assert.ok(result < FORWARD, "expected down strike to be < forward");
  });

  test("larger k → larger distance from forward", () => {
    const now = 1_700_000_000_000;
    const m = mkMarketExpiring(now + 30 * 86_400 * 1000);
    const k1 = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1, direction: "up", atMs: now },
    );
    const k2 = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 2, direction: "up", atMs: now },
    );
    assert.ok(k2 > k1, "k=2 should be further out than k=1");
  });

  test("more time → larger distance (sqrt scaling)", () => {
    const now = 1_700_000_000_000;
    const oneDay = mkMarketExpiring(now + 86_400_000);
    const oneMonth = mkMarketExpiring(now + 30 * 86_400_000);
    const distDay = oneDay.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1, direction: "up", atMs: now },
    );
    const distMonth = oneMonth.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1, direction: "up", atMs: now },
    );
    assert.ok(
      distMonth > distDay,
      "1-month strike should be further out than 1-day strike",
    );
  });

  test("result is snapped to the strike grid", () => {
    const now = 1_700_000_000_000;
    const m = mkMarketExpiring(now + 7 * 86_400_000);
    const result = m.strikeAtSigma(
      { forwardRaw: FORWARD, sviSigmaRaw: SIGMA_RAW },
      { k: 1.5, direction: "up", atMs: now },
    );
    // (result - minStrike) % tickSize === 0n
    assert.equal((result - FIFTY_K_USD) % HUNDRED_USD, 0n);
  });
});
