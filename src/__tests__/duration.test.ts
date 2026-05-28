import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { seconds, minutes, hours, days } from "../duration";

describe("Duration helpers", () => {
  test("seconds(1) = 1000", () => {
    assert.equal(seconds(1), 1000);
  });
  test("minutes(1) = 60_000", () => {
    assert.equal(minutes(1), 60_000);
  });
  test("hours(1) = 3_600_000", () => {
    assert.equal(hours(1), 3_600_000);
  });
  test("days(1) = 86_400_000", () => {
    assert.equal(days(1), 86_400_000);
  });
  test("days(7) = 604_800_000", () => {
    assert.equal(days(7), 7 * 24 * 60 * 60 * 1000);
  });
  test("accepts fractional values", () => {
    assert.equal(seconds(0.5), 500);
    assert.equal(minutes(2.5), 150_000);
  });
  test("composable with arithmetic", () => {
    // "in 1h30min"
    assert.equal(hours(1) + minutes(30), 5_400_000);
  });
});
