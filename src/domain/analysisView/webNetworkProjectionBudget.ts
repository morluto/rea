import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../parameterBudget.js";
import { WEB_NETWORK_CAPTURE_LIMITS } from "../webNetworkCapture.js";

export const WEB_NETWORK_PROJECTION_BUDGET = {
  minimum: 1,
  maximum: 1024 * 1024 * 1024,
  default_value: WEB_NETWORK_CAPTURE_LIMITS.outputBytes,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const webNetworkProjectionBytesSchema = z
  .int()
  .min(WEB_NETWORK_PROJECTION_BUDGET.minimum)
  .max(WEB_NETWORK_PROJECTION_BUDGET.maximum)
  .exactOptional()
  .describe(
    "Maximum bytes charged for the admitted capture, retained facts and temporary work of this projection; default 96 MiB, maximum 1 GiB. A refusal reports it as details.limit.",
  );

export interface WebNetworkProjectionRequest {
  readonly operation: string;
  readonly parameter: string;
}

export const ANALYSIS_VIEW_PROJECTION_REQUEST: WebNetworkProjectionRequest = {
  operation: "inspect_analysis_view",
  parameter: "view.max_projection_bytes",
};

export const ENDPOINT_COMPARISON_PROJECTION_REQUEST = {
  operation: "compare_static_and_observed_endpoints",
  parameter: "max_projection_bytes",
} as const satisfies WebNetworkProjectionRequest;

export const webNetworkProjectionLimit = (
  parameter: string,
  effectiveBytes: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    parameter,
    WEB_NETWORK_PROJECTION_BUDGET,
    effectiveBytes,
  );
