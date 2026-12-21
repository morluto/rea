import { PACKAGE_METADATA } from "../generatedPackageMetadata.js";

export const EVMOLE_VERSION = PACKAGE_METADATA.evmoleVersion;

export const EVMOLE_PROVIDER_IDENTITY = {
  id: "evmole-interface",
  name: "REA EVM interface adapter",
  version: `evmole@${EVMOLE_VERSION}`,
} as const;
