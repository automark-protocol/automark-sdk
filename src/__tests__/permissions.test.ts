// Tests for the permission helpers — pure, bitwise functions.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  PERMISSIONS,
  PERMISSIONS_WHITELIST,
  hasPermission,
  combinePermissions,
  decomposePermissions,
} from "../permissions";

describe("PERMISSIONS constants", () => {
  test("bits mirror vault.move (1, 2, 4, 8, 16, 32, 64, 128)", () => {
    assert.equal(PERMISSIONS.MINT_BINARY, 1);
    assert.equal(PERMISSIONS.REDEEM_BINARY, 2);
    assert.equal(PERMISSIONS.MINT_RANGE, 4);
    assert.equal(PERMISSIONS.REDEEM_RANGE, 8);
    assert.equal(PERMISSIONS.SUPPLY_PLP, 16);
    assert.equal(PERMISSIONS.WITHDRAW_PLP, 32);
    assert.equal(PERMISSIONS.PM_DEPOSIT, 64);
    assert.equal(PERMISSIONS.PM_WITHDRAW, 128);
  });

  test("PERMISSIONS_WHITELIST == 255 (all 8 bits)", () => {
    assert.equal(PERMISSIONS_WHITELIST, 255);
  });

  test("whitelist == OR of every individual bit", () => {
    const allBits = Object.values(PERMISSIONS).reduce((acc, b) => acc | b, 0);
    assert.equal(allBits, PERMISSIONS_WHITELIST);
  });
});

describe("combinePermissions", () => {
  test("empty returns 0", () => {
    assert.equal(combinePermissions(), 0);
  });

  test("one bit returns the bit itself", () => {
    assert.equal(combinePermissions(PERMISSIONS.MINT_BINARY), 1);
  });

  test("MINT_BINARY | REDEEM_BINARY == 3", () => {
    assert.equal(
      combinePermissions(PERMISSIONS.MINT_BINARY, PERMISSIONS.REDEEM_BINARY),
      3,
    );
  });

  test("4 typical bits for a binary-trade + PM strategy", () => {
    const perms = combinePermissions(
      PERMISSIONS.MINT_BINARY,
      PERMISSIONS.REDEEM_BINARY,
      PERMISSIONS.PM_DEPOSIT,
      PERMISSIONS.PM_WITHDRAW,
    );
    assert.equal(perms, 1 | 2 | 64 | 128); // 195
  });

  test("idempotent — repeated bits do not duplicate", () => {
    assert.equal(
      combinePermissions(PERMISSIONS.MINT_BINARY, PERMISSIONS.MINT_BINARY),
      PERMISSIONS.MINT_BINARY,
    );
  });
});

describe("hasPermission", () => {
  test("bit present returns true", () => {
    const perms = combinePermissions(PERMISSIONS.MINT_BINARY, PERMISSIONS.PM_DEPOSIT);
    assert.equal(hasPermission(perms, PERMISSIONS.MINT_BINARY), true);
    assert.equal(hasPermission(perms, PERMISSIONS.PM_DEPOSIT), true);
  });

  test("bit absent returns false", () => {
    const perms = combinePermissions(PERMISSIONS.MINT_BINARY);
    assert.equal(hasPermission(perms, PERMISSIONS.REDEEM_BINARY), false);
    assert.equal(hasPermission(perms, PERMISSIONS.PM_DEPOSIT), false);
  });

  test("accepts bigint (on-chain representation)", () => {
    const perms = 195n; // MINT_BINARY | REDEEM_BINARY | PM_DEPOSIT | PM_WITHDRAW
    assert.equal(hasPermission(perms, PERMISSIONS.MINT_BINARY), true);
    assert.equal(hasPermission(perms, PERMISSIONS.SUPPLY_PLP), false);
  });

  test("0 has no permission", () => {
    assert.equal(hasPermission(0, PERMISSIONS.MINT_BINARY), false);
  });
});

describe("decomposePermissions", () => {
  test("returns names in definition order", () => {
    const perms = combinePermissions(PERMISSIONS.MINT_BINARY, PERMISSIONS.PM_DEPOSIT);
    assert.deepEqual(decomposePermissions(perms), ["MINT_BINARY", "PM_DEPOSIT"]);
  });

  test("full whitelist lists all 8 names", () => {
    const all = decomposePermissions(PERMISSIONS_WHITELIST);
    assert.equal(all.length, 8);
    assert.deepEqual(all, [
      "MINT_BINARY",
      "REDEEM_BINARY",
      "MINT_RANGE",
      "REDEEM_RANGE",
      "SUPPLY_PLP",
      "WITHDRAW_PLP",
      "PM_DEPOSIT",
      "PM_WITHDRAW",
    ]);
  });

  test("0 returns an empty list", () => {
    assert.deepEqual(decomposePermissions(0), []);
  });

  test("accepts bigint", () => {
    assert.deepEqual(decomposePermissions(3n), ["MINT_BINARY", "REDEEM_BINARY"]);
  });

  test("ignores bits above the whitelist (defensive — if on-chain has an odd bit)", () => {
    // bit 8 (256) is not in the enum — decompose only returns known bits
    const perms = PERMISSIONS.MINT_BINARY | 256;
    assert.deepEqual(decomposePermissions(perms), ["MINT_BINARY"]);
  });
});
