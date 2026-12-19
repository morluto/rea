import type { ArtifactInspectionPort } from "../../../src/application/ArtifactInspectionExecution.js";
import type { ProviderIdentity } from "../../../src/ports/AnalysisProvider.js";

export const inspectionTestProvider = <Input, Report>(
  identity: ProviderIdentity,
  inspect: ArtifactInspectionPort<Input, Report>["inspect"],
) => ({ identity, inspect, inspectAndClose: inspect });
