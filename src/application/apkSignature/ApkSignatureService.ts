import { ArtifactProviderService } from "../ArtifactProviderService.js";
import { inspectApkSignatureInputSchema } from "../../domain/apkSignature/apkSignatureQuery.js";
import {
  requireAnalysisViewRetention,
  type AnalysisViewRetention,
} from "../analysisView/AnalysisViewRetention.js";

import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { ApkSignaturePort } from "../../ports/apkSignature/ApkSignaturePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import {
  apkSignatureMatchesSubject,
  apkSignatureResultSchema,
} from "../../domain/apkSignature/apkSignatureReport.js";
import type { Evidence } from "../../domain/evidence.js";
import { createAnalysisExecutionEvidence } from "../../domain/analysisObservation.js";
import { err, type Result } from "../../domain/result.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";
import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";

const OPERATION = "inspect_apk_signature";

export class ApkSignatureService extends ArtifactProviderService<ApkSignaturePort> {
  async inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
    retention: AnalysisViewRetention = {
      evidenceById: undefined,
      recordEvidence: undefined,
    },
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    const input = parseAnalysisInput(
      OPERATION,
      rawInput,
      inspectApkSignatureInputSchema,
      options?.signal,
    );
    if (!input.ok) return input;
    const { detail, view, ...parameters } = input.value;
    if (detail === "summary") {
      const ready = requireAnalysisViewRetention(OPERATION, retention);
      if (!ready.ok) return ready;
    }
    const inspected = await this.provider.inspect(parameters, options);
    if (!inspected.ok) return inspected;
    const execution = inspected.value;
    const report = apkSignatureResultSchema.safeParse(execution.result);
    if (
      !report.success ||
      report.data.artifact.path !== input.value.path ||
      execution.subject.path !== input.value.path ||
      !apkSignatureMatchesSubject(report.data.artifact, execution.subject)
    )
      return err(
        new AnalysisOutputError(
          OPERATION,
          "APK signature reader returned malformed data or changed the selected artifact identity.",
        ),
      );
    const completed = completeProviderEvidence(
      createAnalysisExecutionEvidence(
        OPERATION,
        { ...selectedParameters(parameters), path: input.value.path },
        { ...execution, result: report.data },
        "observed",
      ),
      options?.signal,
    );
    if (!completed.ok) return completed;
    if (detail !== "summary") return completed;
    const service = await import("../analysisView/AnalysisViewService.js");
    const ready = completeProviderEvidence(completed.value, options?.signal);
    if (!ready.ok) return ready;
    return service.projectRetainedAnalysis(
      ready.value,
      retention,
      view === undefined
        ? { kind: "summary" }
        : { kind: "apk-signature", ...view },
    );
  }
}
