import type { ExecutionOptions } from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import { createEvidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import { jsonValueSchema } from "../../domain/jsonValue.js";
import {
  inspectShellbagsInputSchema,
  shellbagsResultSchema,
  type InspectShellbagsInput,
  type ShellbagsResult,
} from "../../domain/shellbags/shellbags.js";
import type { ShellbagPort } from "./ShellbagPort.js";

const OPERATION = "inspect_shellbags";

export class ShellbagService {
  constructor(readonly provider: ShellbagPort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  async inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<import("../../domain/evidence.js").Evidence, AnalysisError>> {
    if (options?.signal?.aborted)
      return err(
        new AnalysisCancelledError(OPERATION, {
          cause: options.signal.reason,
        }),
      );
    const input = inspectShellbagsInputSchema.safeParse(rawInput);
    if (!input.success)
      return err(
        analysisInputErrorFromIssues(OPERATION, input.error.issues, rawInput, {
          cause: input.error,
        }),
      );
    const inspected = await this.provider.inspect(input.data, options);
    if (!inspected.ok) return inspected;
    const execution = inspected.value;
    const report = shellbagsResultSchema.safeParse(execution.result);
    if (
      !report.success ||
      execution.subject == null ||
      report.data.artifact.path !== input.data.path ||
      execution.subject.path !== input.data.path
    )
      return err(
        new AnalysisOutputError(
          OPERATION,
          "ShellBag adapter returned malformed data or changed the selected hive identity.",
        ),
      );
    const result: ShellbagsResult = report.data;
    return ok(
      createEvidence(execution.subject, execution.provider, {
        operation: OPERATION,
        parameters: {
          path: input.data.path,
          ...(input.data.hiveKind === undefined
            ? {}
            : { hiveKind: input.data.hiveKind }),
          ...(input.data.user === undefined ? {} : { user: input.data.user }),
        },
        result: jsonValueSchema.parse(result),
        ...(execution.rawResult === null
          ? {}
          : { rawResult: execution.rawResult }),
        confidence: "observed",
        locations: execution.locations,
        limitations: execution.limitations,
      }),
    );
  }
}
