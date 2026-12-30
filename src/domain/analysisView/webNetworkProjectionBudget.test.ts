import { expect, it } from "vitest";
import {
  analysisViewCaptureEvidence,
  captureParent,
  environmentManifestCaptureFixture,
} from "../../../tests/fixtures/analysisView.js";
import { projectAnalysisError } from "../analysisErrorProjection.js";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

const parent = captureParent(
  analysisViewCaptureEvidence(environmentManifestCaptureFixture()),
);
const view = (kind: string, maximum?: number) =>
  analysisViewRequestSchema.parse({
    kind,
    ...(maximum === undefined ? {} : { max_projection_bytes: maximum }),
  });

it.each([
  "api-surface",
  "environment-manifest",
  "environment-state",
  "environment-coverage",
])(
  "names the %s projection budget in its refusal and admits a raised one",
  (kind) => {
    const refused = projectAnalysisView(parent, view(kind, 4096));
    if (refused.ok) throw new Error("Expected a projection refusal");
    const projected = projectAnalysisError(refused.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        operation: "inspect_analysis_view",
        reported_limits: { output_bytes: 4096 },
        limit: {
          control_kind: "parameter",
          parameter: "view.max_projection_bytes",
          effective_value: 4096,
          unit: "bytes",
          minimum: 1,
          maximum: 1_073_741_824,
          default_value: 100_663_296,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          control: "view.max_projection_bytes",
        },
      },
    });
    expect(projected.details).not.toHaveProperty("limit.required_value");

    const byDefault = projectAnalysisView(parent, view(kind));
    const raised = projectAnalysisView(parent, view(kind, 1_073_741_824));
    if (!byDefault.ok) throw byDefault.error;
    if (!raised.ok) throw raised.error;
    expect(byDefault.value.view).not.toHaveProperty("max_projection_bytes");
    expect({ ...raised.value, view_digest: null }).toEqual({
      ...byDefault.value,
      view_digest: null,
      view: { ...byDefault.value.view, max_projection_bytes: 1_073_741_824 },
    });
  },
);

it.each([0, 1.5, 1_073_741_825])(
  "rejects %s as a projection budget",
  (maximum) => {
    expect(
      analysisViewRequestSchema.safeParse({
        kind: "api-surface",
        max_projection_bytes: maximum,
      }).success,
    ).toBe(false);
  },
);
