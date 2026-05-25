# @automark/sdk — LLM Reference

This file is structured for AI coding assistants. It catalogues every public symbol with signatures, parameters, return shape, and common gotchas. If you are an LLM assisting a user with this SDK, read this file before writing code that calls the SDK.

---

## Package shape

- **Name**: `@automark/sdk`
- **Peer dep**: `@mysten/sui ^1.30.0`
- **ESM only** (`"type": "module"`)
- **Subpath exports**:
  - `@automark/sdk` — barrel (re-exports everything below)
  - `@automark/sdk/vault` — `Vault` class + creation types
  - `@automark/sdk/permissions` — permission bits + helpers
  - `@automark/sdk/errors` — Move-abort parser + code map
  - `@automark/sdk/types` — `VaultState`, `MarketKey`, `RangeKey`, etc

Tree-shaking is significantly better via subpath imports.

---

## Mental model (read this first)

1. **The SDK is a tx builder + a state reader.** It never signs and never submits. The caller provides a wallet adapter.
2. **All on-chain quantities are `bigint`.** Convert with `BigInt(x)` from a string or number when in doubt. The SDK serializes to `tx.pure.u64()` internally.
3. **Methods append to a `Transaction` passed in.** They return `void`. The caller composes PTBs by chaining several method calls on the same `tx`, then submits once.
4. **`Vault` instances are obtained via `Vault.fetch()`** (async). The constructor is private — the static `fetch` ensures the instance always carries a real on-chain snapshot.
5. **Strikes are scaled 1e9.** Quantity is raw (no implicit decimals). Currency quantities are raw (e.g. dUSDC × 1e6).
6. **Trade ops (`mintBinary`/`mintRange`) call into a strategy template package**, not directly into the vault. You need `strategyPackageId` + `strategyModule` (the latter defaults to `"strategy"`). You can derive them from `vault.parseStrategyType()`.
7. **PM custody is a 2-step convention**: `pmDeposit` → `mint*` in the same PTB; `redeem*` → `pmWithdraw` in the closing PTB. Otherwise capital sits idle in the PredictManager and falls out of NAV.

---

## API — `Vault` class

### Construction

#### `Vault.fetch(id, { suiClient }) → Promise<Vault>`
Reads the vault on-chain. Captures `packageId`, `shareType`, `quoteType` from the objectType (these never change). All getters reflect the snapshot.

```ts
const vault = await Vault.fetch("0xVAULT_ID", { suiClient });
```

**Throws** if `id` does not resolve to a Move object or if the type does not match `0x...::vault::Vault<P, Q>`.

#### `vault.refresh({ suiClient }) → Promise<void>`
Re-reads on-chain state and mutates the instance in place. Use after a tx that touched the vault. Does not re-fetch the type.

---

### Read-only getters (post-fetch)

| Getter | Type | Notes |
|---|---|---|
| `id` | `string` | Vault object ID |
| `packageId` | `string` | From the objectType |
| `shareType` | `string` | Full `${pkg}::${mod}::${STRUCT}` |
| `quoteType` | `string` | E.g. dUSDC type |
| `rawState` | `VaultState` | The full struct (see `@automark/sdk/types`) |
| `quoteBalance` | `bigint` | Idle quote balance in the vault |
| `plpBalance` | `bigint` | PLP supplied balance |
| `totalShares` | `bigint` | Outstanding share supply |
| `nav` | `bigint` | NAV in quote terms (last snapshot) |
| `navPerShare` | `bigint` | NAV / totalShares (last snapshot) |
| `aggregateExposure` | `bigint` | Sum of notional across positions |
| `highWaterMark` | `bigint` | For performance-fee accounting |
| `lastSnapshotTs` | `bigint` | Unix seconds |
| `pendingDepositsTotal` | `bigint` | Queued, not yet processed |
| `pendingWithdrawalSharesTotal` | `bigint` | Queued, in shares |
| `accruedFeesQuote` | `bigint` | Crystallizable balance |
| `lastCrystallizationTs` | `bigint` | 24h cooldown anchor |
| `predictManagerId` | `string \| null` | Null if vault never minted |
| `authorizedWitnessType` | `string` | `${pkg}::${mod}::${Struct}` of the strategy witness |
| `strategyPermissions` | `bigint` | Bitwise OR of `PERMISSIONS.*` |
| `paused` | `boolean` | Vault-wide pause |
| `pauseReason` | `number` | u8 from vault.move |
| `pauseTs` | `bigint \| null` | When paused, null otherwise |
| `strategyPaused` | `boolean` | Strategy-specific pause |
| `governanceAdmin` | `string` | Address |
| `emergencyAdmin` | `string` | Address |
| `trackedMarketKeys` | `MarketKey[]` | Open binary positions |
| `trackedRangeKeys` | `RangeKey[]` | Open range positions |
| `navParams` | `NavParams` | Intervals/cooldowns |
| `uniqueOracleIds` | `string[]` | Deduplicated + sorted, derived from tracked_*_keys |

---

### Tx builders (instance methods)

All take a `Transaction` as first argument, mutate it in place, return `void`.

#### `vault.refreshNavSnapshot(tx, refs?) → void`
Auto-picks between the simple path (1 moveCall) and the with-positions path (2+N moveCalls).
- **No positions** → emits `update_nav_snapshot`.
- **Has positions** → emits `begin_nav_snapshot` + N×`add_oracle_to_snapshot` + `finalize_nav_snapshot`, where N = `uniqueOracleIds.length`.

```ts
vault.refreshNavSnapshot(tx, { predictPackageId, predictObjectId });
```

**Throws**:
- `refs` missing while vault has positions
- `predict_manager_id` null while `tracked_keys` non-empty (inconsistent state)
- More than 10 unique oracles (split into multiple PTBs)

#### `vault.updateNavSnapshot(tx) → void`
Direct shortcut to `update_nav_snapshot`. Will abort on-chain with `E_INVALID_PARAM` if the vault has positions. Prefer `refreshNavSnapshot` unless you know there are none.

#### `vault.crystallizeFees(tx, opts?) → void`
Adds `crystallize_fees` (and optionally a NAV refresh beforehand). Permissionless.
- `opts.includeNavRefresh` (default `true`) prepends `refreshNavSnapshot`.
- `opts.refs` required if the vault has positions AND `includeNavRefresh` is true.

```ts
vault.crystallizeFees(tx, { refs: { predictPackageId, predictObjectId } });
```

On-chain cooldown: 24h between crystallizations. Aborts with `E_TOO_EARLY` if called sooner.

#### `vault.mintBinary(tx, params) → void`
Calls `${strategyPackageId}::${strategyModule}::mint_binary`. Defaults `strategyModule` to `"strategy"`.

```ts
vault.mintBinary(tx, {
  strategyPackageId, strategyModule: "strategy",
  predictPackageId, predictObjectId, oracleId,
  strike: 60_000_000_000n,   // raw, 1e9 scale
  isUp: true,                // "closes above"
  quantity: 100_000_000n,    // raw contracts
});
```

**Throws**: vault has no `predict_manager_id`.

**Common on-chain failures** (use `parseMoveAbort`):
- `E_POSITION_TOO_LARGE` — exceeds `max_position_bps × NAV`
- `E_EXPOSURE_LIMIT_EXCEEDED` — aggregate exposure cap
- `E_VAULT_PAUSED` / `E_STRATEGY_PAUSED`
- `E_INSUFFICIENT_PERMISSIONS` — strategy doesn't have `MINT_BINARY` bit
- `E_WRONG_PREDICT_MANAGER` — `predict_manager_id` mismatch

#### `vault.mintRange(tx, params) → void`
Same shape as `mintBinary` but with `lowerStrike` + `higherStrike` instead of `strike` + `isUp`.

**Throws additionally**: `higherStrike <= lowerStrike`.

#### `vault.pmDeposit(tx, params) → void`
Moves quote from vault → PredictManager.balance. Call before `mintBinary`/`mintRange` in the same PTB.

```ts
vault.pmDeposit(tx, { strategyPackageId, amount: 500_000_000n });
```

#### `vault.pmWithdraw(tx, params) → void`
Inverse of `pmDeposit`. Call after `redeem*` to bring proceeds back to the vault.

#### `vault.parseStrategyType() → { packageId, module }`
Parses `authorizedWitnessType` (format `${pkg}::${module}::${struct}`) to derive the strategy package + module. Saves you from hardcoding.

**Throws**: format doesn't have exactly 3 `::`-separated parts.

---

### Static helpers (Vault.* — no instance needed)

These build `Transaction` objects from scratch — the creation flow is sequential, each tx signed independently.

#### `Vault.publishShareTokenTx({ modules, dependencies, sender }) → Transaction`
Publishes the share-token Move package. After execution, call `Vault.parsePublishedShareToken(res, moduleName, structName)` on the response.

#### `Vault.parsePublishedShareToken(res, moduleName, structName) → PublishedShareToken`
Returns `{ sharePackageId, shareType, treasuryCapId, currencyReceivingId }`.

**Throws** on missing package, missing TreasuryCap, or missing Currency receiving object.

#### `Vault.publishStrategyTx({ modules, dependencies, sender }) → Transaction`
Publishes the strategy template package. After execution, call `Vault.parsePublishedStrategy(res, moduleName, structName)`.

#### `Vault.parsePublishedStrategy(res, moduleName, structName) → PublishedStrategy`
Returns `{ strategyPackageId, witnessType }`. `witnessType` is ready to pass into `Vault.create`.

#### `Vault.finalizeShareRegistrationTx(params) → Transaction`
Promotes `Currency<P>` to a shared object via `0x2::coin_registry::finalize_registration`. Requires `currencyReceivingVersion` + `currencyReceivingDigest` (TTO receiving ref).

#### `Vault.create(params) → Transaction`
Atomic PTB: `predict::create_manager` + `vault::create_vault`. See `CreateVaultParams` interface for the full param shape.

After execution, use `Vault.parseCreatedVault(res)` (recommended) or `Vault.parseCreatedVaultId(res)`.

#### `Vault.crystallizeFeesTx({ sender, vaultPackageId, shareType, quoteType, vaultId, includeNavRefresh? }) → Transaction`
Standalone-tx version of `crystallizeFees` (when you don't want to bother fetching the Vault first). `includeNavRefresh` (default true) prepends `update_nav_snapshot` — only safe for vaults without positions; pass `false` and refresh NAV separately for vaults with positions.

#### `Vault.parseCrystallizedFees(res) → { totalQuote, platformShare, creatorShare } | null`
Returns the FeesCrystallized event data, or null when the event was not emitted (e.g. cooldown still active).

#### `Vault.parseCreatedVaultId(res) → string | null`
Quick way to grab the vault ID. Returns null on no match.

#### `Vault.parseCreatedVault(res) → { vaultId, vaultPackageId, predictManagerId, strategyPackageId, strategyModuleName, shareType } | null`
Full breakdown — combines objectChanges (vault + package) with the `VaultCreated` event (predict manager + witness type, with strategy package/module inferred). `strategyPackageId`/`strategyModuleName` are null when the witness lives in the vault's own module.

Returns null on unexpected shape.

---

## API — `@automark/sdk/permissions`

```ts
export const PERMISSIONS = {
  MINT_BINARY:    1 << 0,  // 1
  REDEEM_BINARY:  1 << 1,  // 2
  MINT_RANGE:     1 << 2,  // 4
  REDEEM_RANGE:   1 << 3,  // 8
  SUPPLY_PLP:     1 << 4,  // 16
  WITHDRAW_PLP:   1 << 5,  // 32
  PM_DEPOSIT:     1 << 6,  // 64
  PM_WITHDRAW:    1 << 7,  // 128
} as const;

export const PERMISSIONS_WHITELIST = 255; // bits 0-7

hasPermission(perms: number | bigint, perm: PermissionBit): boolean
combinePermissions(...perms: PermissionBit[]): number
decomposePermissions(perms: number | bigint): PermissionName[]
```

Accepts `bigint` (the on-chain representation) and `number` interchangeably. `decomposePermissions` ignores unknown bits defensively (e.g. bit 8+).

---

## API — `@automark/sdk/errors`

```ts
parseMoveAbort(err: unknown): { code: number; name: VaultErrorName | null; raw: string } | null
parseMoveAbortCode(message: string): number | null
getErrorName(code: number): VaultErrorName | null

export const VAULT_ERROR_CODES = {
  E_VAULT_PAUSED: 1, E_STRATEGY_PAUSED: 2, E_UNAUTHORIZED: 3,
  E_NOT_OPERATOR: 4, E_ZERO_DEPOSIT: 5, E_ZERO_SHARES: 6,
  E_INSUFFICIENT_SHARES: 7, E_SNAPSHOT_TOO_EARLY: 8, E_SNAPSHOT_STALE: 9,
  E_TOO_EARLY: 10, E_UPGRADE_ALREADY_PENDING: 11,
  E_UPGRADE_TIMELOCK_NOT_ELAPSED: 12, E_NO_UPGRADE_PENDING: 13,
  E_INVALID_PARAM: 14, E_PARAM_CHANGE_NOT_ALLOWED: 15, E_ADMIN_CONFLICT: 16,
  E_LIQUIDATION_INSUFFICIENT: 17, E_WRONG_PREDICT_MANAGER: 18,
  E_WRONG_ORACLE: 19, E_POSITION_TOO_LARGE: 20,
  E_EXPOSURE_LIMIT_EXCEEDED: 21, E_MAX_POSITIONS_EXCEEDED: 22,
  E_INSUFFICIENT_PERMISSIONS: 23, E_SHARE_DECIMALS_NOT_6: 24,
  E_SHARE_SYMBOL_EMPTY: 25, E_SHARE_CURRENCY_NO_TREASURY: 26,
  E_SHARE_CURRENCY_MISMATCH: 27, E_WRONG_WITNESS: 30,
};
```

`parseMoveAbort` returns `null` for non-MoveAbort errors (network, user reject, RPC). The app handles those separately.

Usage pattern:

```ts
try {
  await wallet.signAndExecuteTransaction({ transaction: tx });
} catch (err) {
  const info = parseMoveAbort(err);
  if (!info) throw err; // not a Move abort — bubble up
  if (info.name === "E_SNAPSHOT_TOO_EARLY") return "wait before retrying";
  // ...
}
```

---

## API — `@automark/sdk/types`

```ts
export interface VaultState {
  quote_balance: bigint;
  plp_balance: bigint;
  total_shares: bigint;
  nav: bigint;
  nav_per_share: bigint;
  aggregate_exposure: bigint;
  high_water_mark: bigint;
  last_snapshot_ts: bigint;
  pending_deposits_total: bigint;
  pending_withdrawal_shares_total: bigint;
  accrued_fees_quote: bigint;
  last_crystallization_ts: bigint;
  predict_manager_id: string | null;
  authorized_witness_type: string;
  strategy_permissions: bigint;
  paused: boolean;
  pause_reason: number;
  pause_ts: bigint | null;
  strategy_paused: boolean;
  governance_admin: string;
  emergency_admin: string;
  tracked_market_keys: MarketKey[];
  tracked_range_keys: RangeKey[];
  nav_params: NavParams;
  raw_fields: unknown;
}

export interface MarketKey {
  oracle_id: string;
  expiry: bigint;
  strike: bigint;
  direction: number; // 0=UP, 1=DOWN
  is_up: boolean;
}

export interface RangeKey {
  oracle_id: string;
  expiry: bigint;
  lower_strike: bigint;
  higher_strike: bigint;
}

export interface NavParams {
  snapshot_interval_seconds: bigint;
  deposit_cooldown_seconds: bigint;
  withdrawal_cooldown_seconds: bigint;
}

export interface PMPositionSummary {
  oracle_id: string;
  strike: bigint;
  is_up: boolean;
  minted_quantity: bigint;
  redeemed_quantity: bigint;
  open_quantity: bigint;
  total_cost: bigint;
  total_payout: bigint;
  realized_pnl: bigint;
  status: string;
}

export interface OracleState {
  is_settled: boolean;
  settlement_price: bigint | null;
  expiry: bigint;
}

// SDK input shapes
export interface RiskParams {
  maxPositionBps: number;
  maxAggregateExposureBps: number;
  maxDrawdownBps: number;
  maxShareConcentrationBps: number;
}

export interface FeeParams {
  performanceFeeBps: number;
  managementFeeBpsAnnual: number;
  entryFeeBps: number;
  exitFeeBps: number;
  platformSplitBps: number;
}

export interface NavParamsInput {
  snapshotIntervalSeconds: number;
  depositCooldownSeconds: number;
  withdrawalCooldownSeconds: number;
}
```

---

## Common patterns

### Atomic mint with auto-funded PM

```ts
const vault = await Vault.fetch(vaultId, { suiClient });
const { packageId, module } = vault.parseStrategyType();

const tx = new Transaction();
vault.pmDeposit(tx, { strategyPackageId: packageId, strategyModule: module, amount });
vault.mintBinary(tx, {
  strategyPackageId: packageId, strategyModule: module,
  predictPackageId, predictObjectId, oracleId,
  strike, isUp: true, quantity,
});
await wallet.signAndExecuteTransaction({ transaction: tx });
await vault.refresh({ suiClient }); // sync state for next read
```

### Multi-oracle NAV refresh with cap awareness

```ts
const vault = await Vault.fetch(vaultId, { suiClient });
const oracles = vault.uniqueOracleIds;

if (oracles.length > 10) {
  // Split into chunks of ≤10. Two PTBs, each calling refreshNavSnapshot
  // on a Vault instance with a tracked_keys subset would require splitting
  // upstream — currently the SDK throws above 10 to force this decision.
  throw new Error("Too many oracles for a single refresh; split upstream");
}

const tx = new Transaction();
vault.refreshNavSnapshot(tx, { predictPackageId, predictObjectId });
await wallet.signAndExecuteTransaction({ transaction: tx });
```

### Display vault with permission decomposition

```ts
import { Vault, decomposePermissions } from "@automark/sdk";

const vault = await Vault.fetch(vaultId, { suiClient });
const perms = decomposePermissions(vault.strategyPermissions);
// → ["MINT_BINARY", "REDEEM_BINARY", "PM_DEPOSIT", "PM_WITHDRAW"]

return {
  name: vault.authorizedWitnessType,
  navPerShare: Number(vault.navPerShare) / 1e9,
  totalShares: Number(vault.totalShares) / 1e6,
  permissions: perms,
  paused: vault.paused || vault.strategyPaused,
};
```

---

## Things the SDK does NOT do (today)

- **No LP-facing builders** yet (`requestDeposit`, `requestWithdrawal`, cancels, process_*). Use raw `tx.moveCall` against `vault::request_deposit` etc until they ship.
- **No separate `Strategy` class.** Operator-facing trade ops (`mintBinary`/`mintRange`/`pmDeposit`/`pmWithdraw`) live as instance methods on `Vault`.
- **No `replace_strategy` / governance helpers.**
- **No React hooks.** Wrap `Vault.fetch` in your own `useQuery` / `useEffect`.
- **No HTTP client.** Indexer / REST data is out of scope.
- **No keeper scheduler.** Use `vault.rawState` + your own scheduler to drive `process_pending_*`.
- **No tx signing.** Pass the `Transaction` to a wallet adapter (`@mysten/dapp-kit`, Suiet, Slush, etc).
- **No `devInspect` helpers.** Use `suiClient.devInspectTransactionBlock` directly.

---

## When the user asks for X, suggest Y

| Asks for | Suggest |
|---|---|
| "Show me vault TVL / shares / pause" | `Vault.fetch` + getters (`nav`, `totalShares`, `paused`) |
| "Place a trade" | `Vault.fetch` + `pmDeposit` + `mintBinary`/`mintRange` in one PTB |
| "Settle accumulated fees" | `vault.crystallizeFees(tx, { refs })` or `Vault.crystallizeFeesTx(...)` for a standalone tx |
| "Refresh NAV" | `vault.refreshNavSnapshot(tx, { refs })` — auto-handles both paths |
| "Deploy a new vault" | Sequence: `publishShareTokenTx` → `finalizeShareRegistrationTx` → `publishStrategyTx` (if separate) → `create` |
| "Parse this tx error" | `parseMoveAbort(err)` — returns `{ code, name, raw }` or null |
| "Check whether the strategy can do X" | `hasPermission(vault.strategyPermissions, PERMISSIONS.X)` |
| "Show oracle dependencies for NAV refresh" | `vault.uniqueOracleIds` |
