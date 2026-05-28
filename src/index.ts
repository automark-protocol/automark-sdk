// Main barrel. For better tree-shaking, import directly from subpaths:
//   import { Vault } from "@automark/sdk/vault";
//   import { PERMISSIONS } from "@automark/sdk/permissions";
//   import { Market } from "@automark/sdk/market";       ← builder-facing
//   import { Oracle } from "@automark/sdk/oracle";       ← internal (Predict/Move vocab)

export * from "./vault";
export * from "./permissions";
export * from "./errors";
export * from "./types";
export * from "./oracle";
export * from "./market";
export * from "./duration";
export * from "./math";
