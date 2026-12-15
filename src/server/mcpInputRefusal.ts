import {
  AnalysisInputError,
  type AnalysisInputIssue,
} from "../domain/analysisErrorCore.js";
import {
  MCP_INPUT_SCHEMA_SPELLING,
  renderInputSchemaRemediation,
} from "../domain/analysisErrorPresentation.js";
import { projectInputIssueGroupsWithinBudget } from "../domain/inputIssueProjection.js";
import type { ToolAdmission } from "./analysisAdmission.js";
import type { McpToolRequest } from "./McpToolRequest.js";

/** Only untyped failures and over-budget projections need the wire diagnostic. */
const sdkDiagnostic = (tool: string, text: string): string | undefined => {
  const prefix = `Input validation error: Invalid arguments for tool ${tool}:`;
  if (!text.startsWith(prefix)) return undefined;
  const diagnostic = text.slice(prefix.length).trimStart();
  return diagnostic.length === 0 ? undefined : diagnostic;
};

/** Keep each validator message with its own projection. Dotted paths are lossy. */
const projectFields = (
  tool: string,
  validation: NonNullable<McpToolRequest["validation"]>,
  budget: number,
) => {
  const groups = projectInputIssueGroupsWithinBudget(
    validation.issues,
    validation.input,
    budget,
    tool,
  );
  if (groups === undefined) return undefined;
  const mapped: AnalysisInputIssue[] = [];
  const remaining: string[] = [];
  for (const [index, raw] of validation.issues.entries()) {
    const group = groups[index]!;
    const issue = group.length === 1 ? group[0] : undefined;
    const sameField =
      issue !== undefined &&
      raw.path.length === issue.path.length &&
      raw.path.every((part, i) => part === issue.path[i]);
    const sameMessage =
      issue?.message !== undefined && issue.message === raw.message;
    const direct =
      raw.code !== "invalid_union" &&
      raw.code !== "invalid_key" &&
      raw.code !== "unrecognized_keys";
    if (sameField && (sameMessage || (direct && issue.message === undefined))) {
      mapped.push(
        issue.message === undefined
          ? { ...issue, message: raw.message }
          : issue,
      );
    } else {
      for (const issue of group) mapped.push(issue);
      const explainedByIssues =
        raw.code === "unrecognized_keys" &&
        group.length > 0 &&
        group.every((item) => item.message !== undefined);
      if (!explainedByIssues)
        remaining.push(
          raw.path.length === 0
            ? raw.message
            : `${raw.path.map(String).join(".")}: ${raw.message}`,
        );
    }
  }
  return { issues: mapped, remaining: remaining.join(", ") };
};

export const mcpInputRefusal = ({
  tool,
  validation,
  text,
  budget,
  admission,
}: {
  readonly tool: string;
  readonly validation: McpToolRequest["validation"];
  readonly text: string;
  readonly budget: number;
  readonly admission: ToolAdmission | undefined;
}): AnalysisInputError | undefined => {
  const fields =
    validation === undefined
      ? undefined
      : projectFields(tool, validation, budget);
  // A typed refusal stays a refusal even if the SDK changes its wording.
  const limited = validation !== undefined && fields === undefined;
  let issues: readonly AnalysisInputIssue[];
  if (fields === undefined) {
    const diagnostic =
      sdkDiagnostic(tool, text) ?? (limited ? text : undefined);
    if (diagnostic === undefined) return undefined;
    issues = [
      {
        path: [],
        reason: "invalid_value",
        message: diagnostic,
        ...(limited ? { observed: { field_details: "omitted" } } : {}),
      },
    ];
  } else {
    issues = fields.issues;
  }
  // Correcting the arguments alone cannot succeed while the session refuses the tool.
  const refusal = admission?.(tool);
  const summary = `${refusal === undefined ? "" : `${refusal.cause} `}The arguments for MCP tool ${tool} do not match its input contract.`;
  const detail = limited
    ? "Field-level issue projection exceeded its response-derived allowance."
    : fields?.remaining;
  return new AnalysisInputError(
    tool,
    {
      userMessage:
        detail !== undefined && detail.length > 0
          ? `${summary} ${detail}`
          : summary,
      ...(refusal === undefined
        ? {}
        : {
            remediationAction: `${refusal.remediation} ${renderInputSchemaRemediation(tool, MCP_INPUT_SCHEMA_SPELLING)}`,
          }),
    },
    issues,
  );
};
