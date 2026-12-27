import { z } from "zod";
import { Budget } from "../budget.js";
import {
  AnalysisResourceConstraintError,
  unsupportedTarget,
} from "../analysisErrorCore.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import { err, ok, type Result } from "../result.js";
import {
  safeParseOwnedWebNetworkCapture,
  type WebNetworkCapture,
} from "../webNetworkCapture.js";
import { admitAnalysisViewData } from "./analysisViewDataAdmission.js";
import { invalidAnalysisViewSubject } from "./analysisViewErrors.js";
import { analysisInputErrorFromIssues } from "../inputIssueProjection.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ENTRY_BYTES,
  textBytes,
  type Reserve,
} from "./webNetworkRouteTemplates.js";
import { evidenceFileTarget } from "../evidence.js";
import {
  ANALYSIS_VIEW_PROJECTION_REQUEST,
  webNetworkProjectionLimit,
  type WebNetworkProjectionRequest,
} from "./webNetworkProjectionBudget.js";

export const webNetworkProjectionRefusal = (
  request: WebNetworkProjectionRequest,
  reason: string,
  maximumBytes: number,
  cause?: AnalysisError,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    request.operation,
    "memory",
    reason,
    { output_bytes: maximumBytes },
    {
      retryable: false,
      limit: webNetworkProjectionLimit(request.parameter, maximumBytes),
      ...(cause === undefined ? {} : { cause }),
    },
  );

export abstract class WebNetworkProjectionAccumulator {
  readonly #limitations = new Set<string>();
  readonly #bytes: Budget;
  readonly #retained: Budget;
  readonly #temporary: Budget;
  protected readonly scratch: Reserve = (bytes) => this.temporary(bytes);

  protected constructor(
    readonly maximumBytes: number,
    private readonly budgetSubject: string,
    private readonly request = ANALYSIS_VIEW_PROJECTION_REQUEST,
  ) {
    this.#bytes = new Budget(maximumBytes);
    this.#retained = new Budget(maximumBytes);
    this.#temporary = new Budget(maximumBytes);
  }

  #charge(share: Budget, bytes: number): boolean {
    if (!this.#bytes.tryCharge(bytes)) return false;
    return share.tryCharge(bytes);
  }

  #restore(share: Budget, mark: number): void {
    this.#bytes.refund(share.restore(mark));
  }

  protected retain(bytes: number): boolean {
    return this.#charge(this.#retained, bytes);
  }

  protected temporary(bytes: number): boolean {
    return this.#charge(this.#temporary, bytes);
  }

  protected temporaryCheckpoint(): () => void {
    const mark = this.#temporary.used;
    return () => {
      this.#restore(this.#temporary, mark);
    };
  }

  protected retainedCheckpoint(): () => void {
    const mark = this.#retained.used;
    return () => {
      this.#restore(this.#retained, mark);
    };
  }

  protected releaseTemporary(): void {
    this.#restore(this.#temporary, 0);
  }

  protected overBudget(): Result<never, AnalysisError> {
    return err(
      webNetworkProjectionRefusal(
        this.request,
        `${this.budgetSubject} retained state and temporary work exceed the projection representation budget.`,
        this.maximumBytes,
      ),
    );
  }

  admitCaptureClone(value: unknown): Result<void, AnalysisError> {
    return admitAnalysisViewData(value, false, (bytes) =>
      this.retain(bytes) ? ok(undefined) : this.overBudget(),
    );
  }

  admitDerivedBytes(bytes: number): Result<void, AnalysisError> {
    return this.retain(bytes) ? ok(undefined) : this.overBudget();
  }

  admitInlineEvidence(value: unknown): Result<void, AnalysisError> {
    return admitAnalysisViewData(value, true, (bytes) =>
      this.retain(bytes) ? ok(undefined) : this.overBudget(),
    );
  }

  addLimitations(limitations: readonly string[]): Result<void, AnalysisError> {
    const prepared = this.prepareLimitations(limitations);
    if (!prepared.ok) return prepared;
    prepared.value();
    return ok(undefined);
  }

  protected prepareLimitations(
    limitations: readonly string[],
  ): Result<() => void, AnalysisError> {
    const rollbackAdmission = this.retainedCheckpoint();
    const pending = new Set<string>();
    for (const limitation of limitations) {
      if (this.#limitations.has(limitation) || pending.has(limitation))
        continue;
      if (!this.retain(ENTRY_BYTES + textBytes(limitation.length))) {
        rollbackAdmission();
        return this.overBudget();
      }
      pending.add(limitation);
    }
    return ok(() => {
      for (const limitation of pending) this.#limitations.add(limitation);
    });
  }

  protected snapshotLimitations(
    derived: readonly string[],
  ): Result<string[], AnalysisError> {
    const release = this.temporaryCheckpoint();
    if (
      !this.scratch(
        derived.reduce(
          (bytes, limitation) =>
            bytes + ENTRY_BYTES + textBytes(limitation.length),
          0,
        ),
      )
    )
      return this.overBudget();
    try {
      return ok([...new Set([...this.#limitations, ...derived])].sort(compare));
    } finally {
      release();
    }
  }

  protected sortedLimitations(): string[] {
    return [...this.#limitations].sort(compare);
  }
}

const parseHarCapture = (
  parent: AnalysisViewParent,
  operation: string,
  sourceField: string,
): Result<WebNetworkCapture, AnalysisError> => {
  const source = parent.normalizedResult;
  const parsed = safeParseOwnedWebNetworkCapture(source);
  if (!parsed.success)
    return err(
      analysisInputErrorFromIssues(
        operation,
        parsed.error.issues.map((issue) => ({
          ...issue,
          path: [sourceField, "normalized_result", ...issue.path],
        })),
        { [sourceField]: { normalized_result: source } },
        { cause: parsed.error },
      ),
    );
  return ok(parsed.data);
};

export const admitHarCaptureParent = (
  parent: AnalysisViewParent,
  viewKind: "api-surface" | "environment-manifest" | "environment-state",
  accumulator: WebNetworkProjectionAccumulator,
  context: { readonly operation?: string; readonly sourceField?: string } = {},
): Result<WebNetworkCapture, AnalysisError> => {
  const operation = context.operation ?? "inspect_analysis_view";
  const sourceField = context.sourceField ?? "source";
  const unsupported = (reason: string) =>
    err(unsupportedTarget(operation, parent.evidenceId, "evidence", reason));
  if (parent.operation !== "inspect_web_network_capture")
    return unsupported(
      `View ${viewKind} is unsupported for parent operation ${parent.operation}; ${viewKind} requires ${viewKind === "api-surface" ? "inspect_web_network_capture" : "inspect_web_network_capture or capture_browser_scenario"}.`,
    );
  const admitted = accumulator.admitCaptureClone(parent.normalizedResult);
  if (!admitted.ok) return admitted;
  const parsed = parseHarCapture(parent, operation, sourceField);
  if (!parsed.ok) return parsed;
  if (parsed.value.format !== "har")
    return unsupported(
      `${viewKind} does not support capture format ${parsed.value.format}.`,
    );
  const { artifact } = parsed.value;
  const subject = evidenceFileTarget(parent);
  if (
    viewKind !== "api-surface" &&
    artifact.sha256 !== null &&
    (subject == null || subject.sha256 !== artifact.sha256)
  )
    return invalidAnalysisViewSubject(
      "Capture parent subject must identify the report's SHA-256.",
    );
  const declarations = z
    .object({ sensitive_value_count: z.number().int().nonnegative() })
    .safeParse(parent.parameters);
  if (!declarations.success || declarations.data.sensitive_value_count > 0)
    return err(
      unsupportedTarget(
        operation,
        parent.evidenceId,
        "evidence",
        "sensitive_values_unretained: this view cannot safely project this capture because sensitivity declarations are not retained. Use a compatible capture or summary view to inspect retained observations. Do not remove sensitivity declarations to bypass this restriction.",
        { field: "sensitive_value_count" },
      ),
    );
  return ok(parsed.value);
};
