import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Oracle } from "../oracle";

// ── fetch mock ──────────────────────────────────────────────────────────────
//
// Oracle calls global fetch with `${url}/oracles?status=active`. We swap
// global.fetch per-test, restoring after each.

const originalFetch = global.fetch;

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

function mkUpstream(o: Partial<UpstreamOracle> = {}): UpstreamOracle {
  return {
    predict_id: "0xpredict",
    oracle_id: "0xoracle",
    underlying_asset: "BTC",
    expiry: Date.now() + 60 * 60 * 1000,
    status: "active",
    activated_at: null,
    min_strike: 50_000_000_000_000,
    tick_size: 100_000_000_000,
    ...o,
  };
}

function stubFetch(body: unknown, ok = true, status = 200): void {
  global.fetch = (async () => ({
    ok,
    status,
    json: async () => body,
  })) as unknown as typeof fetch;
}

function restoreFetch(): void {
  global.fetch = originalFetch;
}

const TESTNET_OPTS = { network: "testnet" as const };

// ── tests ───────────────────────────────────────────────────────────────────

describe("Oracle.listActive", () => {
  afterEach(restoreFetch);

  test("returns parsed summaries sorted by expiry ascending", async () => {
    stubFetch([
      mkUpstream({ oracle_id: "0x2", expiry: 200 }),
      mkUpstream({ oracle_id: "0x1", expiry: 100 }),
      mkUpstream({ oracle_id: "0x3", expiry: 300 }),
    ]);

    const list = await Oracle.listActive(TESTNET_OPTS);
    assert.deepEqual(
      list.map((o) => o.id),
      ["0x1", "0x2", "0x3"],
    );
  });

  test("filters by asset (case-insensitive)", async () => {
    stubFetch([
      mkUpstream({ oracle_id: "0xb", underlying_asset: "BTC", expiry: 100 }),
      mkUpstream({ oracle_id: "0xe", underlying_asset: "ETH", expiry: 200 }),
    ]);

    const list = await Oracle.listActive({ ...TESTNET_OPTS, asset: "btc" });
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, "0xb");
  });

  test("converts min_strike/tick_size to bigint and exposes camelCase fields", async () => {
    stubFetch([
      mkUpstream({
        oracle_id: "0xa",
        min_strike: 50_000_000_000_000,
        tick_size: 100_000_000_000,
        expiry: 12345,
        activated_at: 999,
      }),
    ]);

    const [first] = await Oracle.listActive(TESTNET_OPTS);
    assert.ok(first);
    assert.equal(first.minStrike, 50_000_000_000_000n);
    assert.equal(first.tickSize, 100_000_000_000n);
    assert.equal(first.expiresAtMs, 12345);
    assert.equal(first.activatedAtMs, 999);
    assert.equal(first.predictId, "0xpredict");
  });

  test("throws on non-2xx response", async () => {
    stubFetch([], false, 503);
    await assert.rejects(Oracle.listActive(TESTNET_OPTS), /predict-server 503/);
  });
});

describe("Oracle.findActive", () => {
  afterEach(restoreFetch);

  test("returns the nearest expiry by default (after expiryAfterMs filter)", async () => {
    const now = 1_000_000;
    stubFetch([
      mkUpstream({ oracle_id: "0x-far", expiry: now + 1_000 }),
      mkUpstream({ oracle_id: "0x-near", expiry: now + 100 }),
      mkUpstream({ oracle_id: "0x-mid", expiry: now + 500 }),
    ]);

    const m = await Oracle.findActive({
      ...TESTNET_OPTS,
      asset: "BTC",
      expiryAfterMs: now,
    });
    assert.equal(m.id, "0x-near");
  });

  test("pick=furthest returns latest expiry", async () => {
    const now = 1_000_000;
    stubFetch([
      mkUpstream({ oracle_id: "0x-near", expiry: now + 100 }),
      mkUpstream({ oracle_id: "0x-far", expiry: now + 1_000 }),
    ]);

    const m = await Oracle.findActive({
      ...TESTNET_OPTS,
      asset: "BTC",
      expiryAfterMs: now,
      pick: "furthest",
    });
    assert.equal(m.id, "0x-far");
  });

  test("excludes candidates with expiry ≤ expiryAfterMs", async () => {
    const now = 1_000_000;
    stubFetch([
      mkUpstream({ oracle_id: "0x-old", expiry: now - 100 }),
      mkUpstream({ oracle_id: "0x-edge", expiry: now }),     // equal — excluded
      mkUpstream({ oracle_id: "0x-fresh", expiry: now + 100 }),
    ]);

    const m = await Oracle.findActive({
      ...TESTNET_OPTS,
      asset: "BTC",
      expiryAfterMs: now,
    });
    assert.equal(m.id, "0x-fresh");
  });

  test("throws when no candidate matches", async () => {
    const now = 1_000_000;
    stubFetch([
      mkUpstream({ oracle_id: "0x-old", expiry: now - 100 }),
    ]);

    await assert.rejects(
      Oracle.findActive({ ...TESTNET_OPTS, asset: "BTC", expiryAfterMs: now }),
      /no active oracle/,
    );
  });

  test("asset filter applies (only ETH oracles considered for asset=ETH)", async () => {
    const now = 1_000_000;
    stubFetch([
      mkUpstream({ oracle_id: "0xbtc", underlying_asset: "BTC", expiry: now + 50 }),
      mkUpstream({ oracle_id: "0xeth", underlying_asset: "ETH", expiry: now + 100 }),
    ]);

    const m = await Oracle.findActive({
      ...TESTNET_OPTS,
      asset: "ETH",
      expiryAfterMs: now,
    });
    assert.equal(m.id, "0xeth");
  });
});

describe("Oracle time filters", () => {
  afterEach(restoreFetch);

  test("expiringWithinMs filters out markets expiring later than ceiling", async () => {
    const now = Date.now();
    stubFetch([
      mkUpstream({ oracle_id: "0xnow", expiry: now + 1_000 }),
      mkUpstream({ oracle_id: "0xlater", expiry: now + 10 * 86400_000 }), // 10 days
    ]);
    const list = await Oracle.listActive({
      ...TESTNET_OPTS,
      expiringWithinMs: 7 * 86400_000, // 7 days
    });
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, "0xnow");
  });

  test("expiringBetweenMs filters absolute range", async () => {
    stubFetch([
      mkUpstream({ oracle_id: "0xa", expiry: 500 }),
      mkUpstream({ oracle_id: "0xb", expiry: 1_500 }),
      mkUpstream({ oracle_id: "0xc", expiry: 2_500 }),
    ]);
    const list = await Oracle.listActive({
      ...TESTNET_OPTS,
      expiringBetweenMs: [1_000, 2_000],
    });
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, "0xb");
  });

  test("expiringWithinMs + expiryAfterMs combine as a window", async () => {
    const now = Date.now();
    stubFetch([
      mkUpstream({ oracle_id: "0xtoo-soon", expiry: now + 1_000 }),
      mkUpstream({ oracle_id: "0xin-window", expiry: now + 60 * 60 * 1000 }), // +1h
      mkUpstream({ oracle_id: "0xtoo-late", expiry: now + 3 * 86400_000 }),    // +3d
    ]);
    const list = await Oracle.listActive({
      ...TESTNET_OPTS,
      expiryAfterMs: now + 30 * 60 * 1000,    // floor: > 30min from now
      expiringWithinMs: 2 * 60 * 60 * 1000,   // ceiling: ≤ now + 2h
    });
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, "0xin-window");
  });

  test("rejects mutex combo: expiringWithinMs + expiringBetweenMs", async () => {
    await assert.rejects(
      Oracle.listActive({
        ...TESTNET_OPTS,
        expiringWithinMs: 1_000,
        expiringBetweenMs: [0, 1_000],
      }),
      /mutually exclusive/,
    );
  });

  test("rejects expiringWithinMs <= 0", async () => {
    await assert.rejects(
      Oracle.listActive({ ...TESTNET_OPTS, expiringWithinMs: 0 }),
      /must be > 0/,
    );
    await assert.rejects(
      Oracle.listActive({ ...TESTNET_OPTS, expiringWithinMs: -100 }),
      /must be > 0/,
    );
  });

  test("rejects expiringBetweenMs with from >= to", async () => {
    await assert.rejects(
      Oracle.listActive({ ...TESTNET_OPTS, expiringBetweenMs: [2_000, 1_000] }),
      /must be </,
    );
    await assert.rejects(
      Oracle.listActive({ ...TESTNET_OPTS, expiringBetweenMs: [1_000, 1_000] }),
      /must be </,
    );
  });

  test("findActive applies expiringWithinMs", async () => {
    const now = Date.now();
    stubFetch([
      mkUpstream({ oracle_id: "0xnow", expiry: now + 1_000 }),
      mkUpstream({ oracle_id: "0xlate", expiry: now + 10 * 86400_000 }),
    ]);
    const m = await Oracle.findActive({
      ...TESTNET_OPTS,
      asset: "BTC",
      expiringWithinMs: 7 * 86400_000,
    });
    assert.equal(m.id, "0xnow");
  });

  test("findActive throws when filters leave no candidates", async () => {
    const now = Date.now();
    stubFetch([
      mkUpstream({ oracle_id: "0xnow", expiry: now + 1_000 }),
    ]);
    await assert.rejects(
      Oracle.findActive({
        ...TESTNET_OPTS,
        asset: "BTC",
        expiringBetweenMs: [now + 86400_000, now + 2 * 86400_000],
      }),
      /matching the time filters/,
    );
  });
});

describe("Oracle.getById", () => {
  afterEach(restoreFetch);

  test("returns the oracle matching id (case-insensitive)", async () => {
    stubFetch([
      mkUpstream({ oracle_id: "0xABC", expiry: 100 }),
      mkUpstream({ oracle_id: "0xdef", expiry: 200 }),
    ]);

    const m = await Oracle.getById("0xabc", TESTNET_OPTS);
    assert.ok(m);
    assert.equal(m.id, "0xABC");
  });

  test("returns null when id not present in actives", async () => {
    stubFetch([mkUpstream({ oracle_id: "0xa" })]);
    const m = await Oracle.getById("0xnonexistent", TESTNET_OPTS);
    assert.equal(m, null);
  });
});
