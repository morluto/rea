import type { ProviderIdentity } from "../ports/AnalysisProvider.js";

/** Identity for the cross-platform native desktop window observation provider. */
export const NATIVE_UI_PROVIDER_IDENTITY: ProviderIdentity = Object.freeze({
  id: "native-ui",
  name: "Native UI Observation",
  version: "1.0.0",
});
