import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  bigintMin,
  bigintMax,
  bigintClamp,
  usdFromRaw,
  usdToRaw,
  USD_SCALE_RAW,
} from "../math";

describe("bigintMin", () => {
  test("returns the smaller value", () => {
    assert.equal(bigintMin(3n, 7n), 3n);
    assert.equal(bigintMin(7n, 3n), 3n);
  });
  test("ties return either (here: a)", () => {
    assert.equal(bigintMin(5n, 5n), 5n);
  });
  test("works with negatives", () => {
    assert.equal(bigintMin(-5n, -10n), -10n);
  });
});

describe("bigintMax", () => {
  test("returns the larger value", () => {
    assert.equal(bigintMax(3n, 7n), 7n);
    assert.equal(bigintMax(7n, 3n), 7n);
  });
  test("works with negatives", () => {
    assert.equal(bigintMax(-5n, -10n), -5n);
  });
});

describe("bigintClamp", () => {
  test("returns value when in range", () => {
    assert.equal(bigintClamp(5n, 1n, 10n), 5n);
  });
  test("clamps to min when below", () => {
    assert.equal(bigintClamp(0n, 1n, 10n), 1n);
  });
  test("clamps to max when above", () => {
    assert.equal(bigintClamp(99n, 1n, 10n), 10n);
  });
  test("value === min returns min (inclusive)", () => {
    assert.equal(bigintClamp(1n, 1n, 10n), 1n);
  });
  test("value === max returns max (inclusive)", () => {
    assert.equal(bigintClamp(10n, 1n, 10n), 10n);
  });
  test("throws when min > max", () => {
    assert.throws(() => bigintClamp(5n, 10n, 1n), /min .* > max/);
  });
});

describe("usdFromRaw / usdToRaw", () => {
  test("round-trip whole USD", () => {
    assert.equal(usdFromRaw(67_500n * USD_SCALE_RAW), 67_500);
    assert.equal(usdToRaw(67_500), 67_500n * USD_SCALE_RAW);
  });
  test("usdFromRaw truncates past 4 decimals", () => {
    // 67_500.123456789 → keeps 4 decimals only
    const raw = 67_500_123_456_789n;
    assert.equal(usdFromRaw(raw), 67_500.1234);
  });
  test("usdToRaw rounds (no truncation surprises)", () => {
    // 0.1 + 0.2 is the canonical float trap → exactly 0.3 raw
    assert.equal(usdToRaw(0.1 + 0.2), 300_000_000n);
  });
  test("usdFromRaw on zero returns 0", () => {
    assert.equal(usdFromRaw(0n), 0);
  });
  test("USD_SCALE_RAW is 1e9", () => {
    assert.equal(USD_SCALE_RAW, 1_000_000_000n);
  });
});
