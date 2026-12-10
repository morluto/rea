import type { ProviderIdentity } from "../ports/AnalysisProvider.js";

/** Identity for the Windows-only read-only native runtime utilities provider. */
export const NATIVE_WINDOWS_PROVIDER_IDENTITY: ProviderIdentity = Object.freeze(
  {
    id: "native-windows",
    name: "Native Windows runtime utilities",
    version: null,
  },
);
