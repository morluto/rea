import {
  MANAGED_APPLICATION_GRAPH_EXAMPLE,
  MANAGED_NATIVE_VERIFICATION_EXAMPLE,
  MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
} from "../../src/contracts/managed/managedWorkflowExamples.js";
import type { Evidence } from "../../src/domain/evidence.js";

export const retainedReference = (evidence: Evidence) => ({
  kind: "retained-evidence" as const,
  evidence_id: evidence.evidence_id,
});

export const managedEvidenceReferenceCases = {
  verification: {
    name: "verify_managed_native_boundaries",
    inline: MANAGED_NATIVE_VERIFICATION_EXAMPLE,
    retained: {
      managed_boundaries: retainedReference(
        MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
      ),
      native_observations:
        MANAGED_NATIVE_VERIFICATION_EXAMPLE.native_observations.map(
          retainedReference,
        ),
    },
  },
  reconstruction: {
    name: "import_managed_reconstruction",
    inline: MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
    retained: {
      ...MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
      static_members: retainedReference(
        MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members,
      ),
    },
  },
  graph: {
    name: "project_managed_application_graph",
    inline: MANAGED_APPLICATION_GRAPH_EXAMPLE,
    retained: {
      managed_members: retainedReference(
        MANAGED_APPLICATION_GRAPH_EXAMPLE.managed_members,
      ),
    },
  },
} as const;
