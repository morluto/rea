import { unknownTarget } from "../../domain/targetIdentity.js";
import { expect, it } from "vitest";
import { compareStaticAndObservedEndpointsEvidence } from "./StaticObservedEndpointComparisonService.js";
import { STATIC_OBSERVED_ENDPOINT_COMPARISON_EXAMPLE } from "../../contracts/javascript/staticObservedEndpointExample.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { createEvidence } from "../../domain/evidence.js";

it("supports cancellation at a cooperative boundary before publishing a result", async () => {
  const controller = new AbortController();
  const pending = compareStaticAndObservedEndpointsEvidence(
    STATIC_OBSERVED_ENDPOINT_COMPARISON_EXAMPLE,
    undefined,
    { signal: controller.signal },
  );
  controller.abort("stop comparison");
  expect(await pending).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
});

it("admits the combined representation before source authentication can clone it", async () => {
  const result = await compareStaticAndObservedEndpointsEvidence({
    ...STATIC_OBSERVED_ENDPOINT_COMPARISON_EXAMPLE,
    application: {
      ...STATIC_OBSERVED_ENDPOINT_COMPARISON_EXAMPLE.application,
      raw_result: "x".repeat(8 * 1024 * 1024),
    },
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      operation: "compare_static_and_observed_endpoints",
    },
  });
});

it("locates malformed retained capture facts at the named consumer input", async () => {
  const capture = createEvidence(
    unknownTarget("not-observed"),
    STATIC_OBSERVED_ENDPOINT_COMPARISON_EXAMPLE.capture.provider,
    {
      operation: "inspect_web_network_capture",
      parameters: { sensitive_value_count: 0 },
      result: {},
      confidence: "observed",
    },
  );
  const result = await compareStaticAndObservedEndpointsEvidence({
    ...STATIC_OBSERVED_ENDPOINT_COMPARISON_EXAMPLE,
    capture,
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      operation: "compare_static_and_observed_endpoints",
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["capture", "normalized_result", "format"],
        }),
      ]),
    },
  });
});

it("names the comparison's projection budget and admits a raised one without changing its identity", async () => {
  const compare = (maximum?: number) =>
    compareStaticAndObservedEndpointsEvidence({
      ...STATIC_OBSERVED_ENDPOINT_COMPARISON_EXAMPLE,
      ...(maximum === undefined ? {} : { max_projection_bytes: maximum }),
    });
  const refused = await compare(4096);
  if (refused.ok) throw new Error("Expected a projection refusal");
  expect(projectAnalysisError(refused.error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      operation: "compare_static_and_observed_endpoints",
      limit: {
        control_kind: "parameter",
        parameter: "max_projection_bytes",
        effective_value: 4096,
        unit: "bytes",
        minimum: 1,
        maximum: 1_073_741_824,
        default_value: 100_663_296,
        applies_at: "next_call",
      },
    },
  });

  const byDefault = await compare();
  const raised = await compare(1_073_741_824);
  if (!byDefault.ok) throw byDefault.error;
  if (!raised.ok) throw raised.error;
  expect(raised.value.result).toEqual(byDefault.value.result);

  expect(await compare(0)).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [expect.objectContaining({ path: ["max_projection_bytes"] })],
    },
  });
});
