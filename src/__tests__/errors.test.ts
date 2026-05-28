// Tests for the MoveAbort parser + code mapping.
//
// The parser cases cover real dapp-kit / Sui SDK variations we observed in
// consumer logs during development. If any of those patterns break in a
// future upgrade, the test will flag it.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  parseMoveAbortCode,
  parseMoveAbort,
  getErrorName,
  VAULT_ERROR_CODES,
} from "../errors";

describe("VAULT_ERROR_CODES — sanity check vs vault.move mapping", () => {
  test("codes 1-30 match the E_* constants in vault.move", () => {
    assert.equal(VAULT_ERROR_CODES.E_VAULT_PAUSED, 1);
    assert.equal(VAULT_ERROR_CODES.E_ZERO_SHARES, 6);
    assert.equal(VAULT_ERROR_CODES.E_SNAPSHOT_STALE, 9);
    assert.equal(VAULT_ERROR_CODES.E_LIQUIDATION_INSUFFICIENT, 17);
    assert.equal(VAULT_ERROR_CODES.E_MAX_POSITIONS_EXCEEDED, 22);
    assert.equal(VAULT_ERROR_CODES.E_INSUFFICIENT_PERMISSIONS, 23);
    assert.equal(VAULT_ERROR_CODES.E_SHARE_DECIMALS_NOT_6, 24);
    assert.equal(VAULT_ERROR_CODES.E_WRONG_WITNESS, 30);
  });

  test("no duplicate codes", () => {
    const codes = Object.values(VAULT_ERROR_CODES);
    assert.equal(new Set(codes).size, codes.length);
  });
});

describe("parseMoveAbortCode — real formats seen in logs", () => {
  test("canonical dapp-kit format with function_name", () => {
    const msg =
      'MoveAbort(MoveLocation { module: ModuleId { address: 0xabc, name: Identifier("vault") }, function: 23, instruction: 134, function_name: Some("process_pending_deposit") }, 9)';
    assert.equal(parseMoveAbortCode(msg), 9);
  });

  test("format without function_name (older RPC)", () => {
    const msg = "MoveAbort(MoveLocation { module: ModuleId { ... } }, 22)";
    assert.equal(parseMoveAbortCode(msg), 22);
  });

  test("2-digit code is parsed correctly", () => {
    const msg = 'MoveAbort(MoveLocation { ... }, 30)';
    assert.equal(parseMoveAbortCode(msg), 30);
  });

  test("code zero is parsed (does not return null)", () => {
    const msg = 'MoveAbort(MoveLocation { ... }, 0)';
    assert.equal(parseMoveAbortCode(msg), 0);
  });

  test("non-MoveAbort returns null", () => {
    assert.equal(parseMoveAbortCode("RPC error: connection refused"), null);
    assert.equal(parseMoveAbortCode("User rejected the transaction"), null);
    assert.equal(parseMoveAbortCode("Network timeout"), null);
    assert.equal(parseMoveAbortCode(""), null);
  });

  test("MoveAbort without a trailing numeric code returns null", () => {
    assert.equal(parseMoveAbortCode("MoveAbort(MoveLocation { ... })"), null);
  });
});

describe("getErrorName", () => {
  test("known code returns the technical name", () => {
    assert.equal(getErrorName(1), "E_VAULT_PAUSED");
    assert.equal(getErrorName(17), "E_LIQUIDATION_INSUFFICIENT");
    assert.equal(getErrorName(30), "E_WRONG_WITNESS");
  });

  test("unknown code returns null", () => {
    assert.equal(getErrorName(99), null);
    assert.equal(getErrorName(28), null); // gap between 27 and 30
    assert.equal(getErrorName(0), null);
  });
});

describe("parseMoveAbort — structured API", () => {
  test("Error with MoveAbort returns { code, name, raw }", () => {
    const err = new Error(
      'MoveAbort(MoveLocation { module: ModuleId { ..., name: Identifier("vault") }, function: 23, instruction: 134, function_name: Some("process_pending_deposit") }, 9)',
    );
    const info = parseMoveAbort(err);
    assert.ok(info);
    assert.equal(info.code, 9);
    assert.equal(info.name, "E_SNAPSHOT_STALE");
    assert.ok(info.raw.includes("MoveAbort"));
  });

  test("Error without MoveAbort returns null", () => {
    const err = new Error("Network failure");
    assert.equal(parseMoveAbort(err), null);
  });

  test("string instead of Error works", () => {
    const info = parseMoveAbort("MoveAbort(..., 22)");
    assert.ok(info);
    assert.equal(info.code, 22);
    assert.equal(info.name, "E_MAX_POSITIONS_EXCEEDED");
  });

  test("code with gap (28) returns info with name null", () => {
    const info = parseMoveAbort("MoveAbort(MoveLocation { ... }, 28)");
    assert.ok(info);
    assert.equal(info.code, 28);
    assert.equal(info.name, null); // 28 is not in the enum
  });

  test("null/undefined return null", () => {
    assert.equal(parseMoveAbort(null), null);
    assert.equal(parseMoveAbort(undefined), null);
  });
});
