// Strategy permission bits — mirror the on-chain PERMISSION_* constants.
// Each bit authorizes a specific operation that a strategy module may invoke
// against the vault.
//
// Typical usage:
//   import { PERMISSIONS, combinePermissions } from "@automark/sdk/permissions";
//   const perms = combinePermissions(
//     PERMISSIONS.MINT_BINARY,
//     PERMISSIONS.REDEEM_BINARY,
//     PERMISSIONS.PM_DEPOSIT,
//   );
//
// Validate arbitrary bit sets with: (perms & PERMISSIONS_WHITELIST) === perms

export const PERMISSIONS = {
  MINT_BINARY:    1 << 0, // 1
  REDEEM_BINARY:  1 << 1, // 2
  MINT_RANGE:     1 << 2, // 4
  REDEEM_RANGE:   1 << 3, // 8
  SUPPLY_PLP:     1 << 4, // 16
  WITHDRAW_PLP:   1 << 5, // 32
  PM_DEPOSIT:     1 << 6, // 64
  PM_WITHDRAW:    1 << 7, // 128
} as const;

export type PermissionName = keyof typeof PERMISSIONS;
export type PermissionBit = typeof PERMISSIONS[PermissionName];

export const PERMISSIONS_WHITELIST = 255; // bits 0-7

export function hasPermission(perms: number | bigint, perm: PermissionBit): boolean {
  const p = typeof perms === "bigint" ? Number(perms) : perms;
  return (p & perm) === perm;
}

export function combinePermissions(...perms: PermissionBit[]): number {
  return perms.reduce((acc, p) => acc | p, 0);
}

export function decomposePermissions(perms: number | bigint): PermissionName[] {
  const p = typeof perms === "bigint" ? Number(perms) : perms;
  return (Object.entries(PERMISSIONS) as [PermissionName, PermissionBit][])
    .filter(([, bit]) => (p & bit) === bit)
    .map(([name]) => name);
}
