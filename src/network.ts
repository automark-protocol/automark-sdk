// Network refs — single source of truth for on-chain addresses (package IDs,
// shared objects, treasury) per network. External builders consume this to
// avoid manually configuring PREDICT_PACKAGE_ID, PREDICT_OBJECT_ID, quoteType,
// etc.
//
// When the protocol republishes the vault primitive or swaps the predict
// package, the adjustment is made once at the source and propagates here.
//
// Typical usage:
//   import { getNetworkConfig } from "@automark/sdk/network";
//   const cfg = getNetworkConfig("testnet");
//   cfg.predictPackageId, cfg.predictObjectId, cfg.quoteType, ...
//
// Override for custom environments (local forks, private devnets): use the
// constants as defaults and override specific fields before passing them to
// Vault / executor.

export {
  getNetworkConfig,
  getDefaultRpcUrl,
  getDefaultPredictServerUrl,
  NETWORK_CONFIG,
  DEFAULT_RPC_URLS,
  DEFAULT_PREDICT_SERVER_URLS,
  type NetworkConfig,
  type SuiNetwork,
} from "./internal/network";
