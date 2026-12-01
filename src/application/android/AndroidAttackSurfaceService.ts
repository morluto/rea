import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisProtocolError } from "../../domain/analysisErrorCore.js";
import {
  androidAttackSurfaceInputSchema,
  projectAttackSurface,
} from "../../domain/android/androidAttackSurface.js";
import { createEvidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import { ANDROID_APPLICATION_PROVIDER } from "../../domain/investigationProviders.js";
import {
  resolveEvidenceRequest,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { EvidenceWorkflowExecution } from "../investigation/EvidenceWorkflowExecution.js";
import {
  authenticateComponentSelection,
  projectionSourceTarget,
} from "./AndroidProjectionSource.js";

const OPERATION = "project_android_attack_surface" as const;

/**
 * Project structural attack-surface facts from caller-selected package
 * declarations. A retained source reference resolves through the session's
 * Evidence ledger before authentication; an inline record passes through.
 */
export const projectAndroidAttackSurfaceEvidence = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
): Result<EvidenceWorkflowExecution, AnalysisError> => {
  const request = resolveEvidenceRequest(
    OPERATION,
    rawInput,
    androidAttackSurfaceInputSchema,
    lookup,
  );
  if (!request.ok) return request;
  const input = request.value.input;
  const source = authenticateComponentSelection(
    OPERATION,
    input.source_evidence,
    {
      package_name: input.package_name,
      component_coverage: input.component_coverage,
      components: input.components,
    },
  );
  if (!source.ok) return source;
  try {
    const result = projectAttackSurface({
      package_name: input.package_name,
      components: input.components,
      component_coverage: input.component_coverage,
    });
    const evidence = createEvidence(
      projectionSourceTarget(source.value),
      ANDROID_APPLICATION_PROVIDER,
      {
        predicateType: "rea.android-attack-surface",
        operation: OPERATION,
        parameters: {
          package_name: input.package_name,
          component_coverage: input.component_coverage,
          component_count: input.components.length,
          source_evidence_id: source.value?.evidence_id ?? null,
          // The selection stays readable even where the projection drops
          // fields (permission_source) or whole non-exported components.
          components: input.components,
        },
        result,
        rawResult: null,
        confidence: "derived",
        authority: "analyst-inference",
        environment: null,
        limitations: [
          "Findings rank static declarations from caller-selected facts; they do not read an APK or establish exploitability.",
          ...(source.value === undefined
            ? [
                "No source Evidence was linked, so this projection records only the selected declarations, not the APK they came from.",
              ]
            : [
                "The selected components were authenticated against the linked inspect_android_package Evidence; the projection reads no APK itself.",
              ]),
        ],
        evidenceLinks:
          source.value === undefined ? [] : [source.value.evidence_id],
      },
    );
    // The authenticated source travels beside the derived record so the
    // session retains it and a bundle can read the inventory behind the link.
    return ok({
      evidence,
      sources: source.value === undefined ? [] : [source.value],
    });
  } catch (cause: unknown) {
    // Input already parsed against the same schema; a failure here is the
    // projection's own invariant, never caller-supplied data.
    return err(
      new AnalysisProtocolError(
        "Android attack-surface projection produced an invalid result",
        { cause },
      ),
    );
  }
};
