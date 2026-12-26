import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { z } from "zod";
import {
  AnalysisInputError,
  type AnalysisInputIssue,
} from "../domain/analysisErrorCore.js";
import {
  MCP_INPUT_SCHEMA_SPELLING,
  renderInputSchemaRemediation,
} from "../domain/analysisErrorPresentation.js";
import { projectInputIssueGroupsWithinBudget } from "../domain/inputIssueProjection.js";
import { mcpInputElementLimit } from "../config/mcpInputBudget.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../domain/analysisView/analysisViewErrors.js";
import type { ToolAdmission } from "./analysisAdmission.js";

type InputIssues = NonNullable<
  Awaited<ReturnType<StandardSchemaWithJSON["~standard"]["validate"]>>["issues"]
>;

const inputIssueText = ({ path, message }: InputIssues[number]): string =>
  path === undefined || path.length === 0
    ? message
    : `${path.map((part) => String(typeof part === "object" ? part.key : part)).join(".")}: ${message}`;

export const inputIssueDiagnostic = (issues: InputIssues): string =>
  issues.map(inputIssueText).join(", ");

export interface InputValidation {
  readonly input: unknown;
  readonly issues: InputIssues;
  readonly schema: z.ZodType | undefined;
}

const issueWithSourceMessage = (
  raw: z.core.$ZodIssue,
  group: readonly AnalysisInputIssue[],
): AnalysisInputIssue | undefined => {
  const issue = group.length === 1 ? group[0] : undefined;
  if (
    issue === undefined ||
    raw.path.length !== issue.path.length ||
    !raw.path.every((part, i) => part === issue.path[i])
  )
    return undefined;
  if (issue.message !== undefined)
    return issue.message === raw.message ? issue : undefined;
  if (
    raw.code === "invalid_union" ||
    raw.code === "invalid_key" ||
    raw.code === "unrecognized_keys"
  )
    return undefined;
  return { ...issue, message: raw.message };
};

const projectFields = (
  tool: string,
  validation: InputValidation,
  budget: number,
) => {
  if (validation.schema === undefined) return undefined;
  const issues = validation.issues as readonly z.core.$ZodIssue[];
  const groups = projectInputIssueGroupsWithinBudget(
    issues,
    validation.input,
    budget,
    { operation: tool, schema: validation.schema },
  );
  if (groups === undefined) return undefined;
  const mapped: AnalysisInputIssue[] = [];
  const remaining: string[] = [];
  for (const [index, raw] of issues.entries()) {
    const group = groups[index]!;
    const field = issueWithSourceMessage(raw, group);
    if (field !== undefined) mapped.push(field);
    else {
      for (const issue of group) mapped.push(issue);
      const explainedByIssues =
        (raw.code === "unrecognized_keys" || raw.code === "invalid_union") &&
        group.length > 0 &&
        group.every((item) => item.message !== undefined);
      if (!explainedByIssues) remaining.push(inputIssueText(raw));
    }
  }
  return { issues: mapped, remaining: remaining.join(", ") };
};

export const mcpInputRefusal = ({
  tool,
  validation,
  budget,
  admission,
}: {
  readonly tool: string;
  readonly validation: InputValidation;
  readonly budget: number;
  readonly admission: ToolAdmission | undefined;
}): AnalysisInputError => {
  const fields = projectFields(tool, validation, budget);
  const limited = validation.schema !== undefined && fields === undefined;
  let issues: readonly AnalysisInputIssue[];
  if (fields === undefined) {
    const diagnostic = inputIssueDiagnostic(validation.issues);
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

export interface McpEvidenceInputLookup {
  readonly canReferenceEvidence: (name: string) => boolean;
  readonly importAvailability: () => "loaded" | "unloaded" | undefined;
}

const RETAINED_EVIDENCE_FIELD_ELEMENTS = 3;
const EVIDENCE_VIEW_REQUEST_ELEMENTS = 5;

const inputElementRecovery = (
  tool: string,
  maximumInputElements: number,
  lookup: McpEvidenceInputLookup,
): string => {
  const reduceOrRestart =
    "Reduce the combined array elements and object members in the arguments, or restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS allowance for this workload.";
  if (tool === INSPECT_ANALYSIS_VIEW_OPERATION) {
    if (maximumInputElements < EVIDENCE_VIEW_REQUEST_ELEMENTS)
      return reduceOrRestart;
    return 'If using inline Evidence, save the Evidence record as a local JSON file and use source {"kind":"evidence-file","path":"..."}; if it is retained, use its retained-evidence ID. Choose a view that makes the complete retry fit the allowance, or restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS allowance.';
  }
  if (
    maximumInputElements < RETAINED_EVIDENCE_FIELD_ELEMENTS ||
    !lookup.canReferenceEvidence(tool)
  )
    return reduceOrRestart;
  const reference =
    'For source Evidence retained in this connection, use {"kind":"retained-evidence","evidence_id":"ev_..."} for declared Evidence fields only if the complete retry fits the allowance. Use a summary\'s parent_evidence_id for its complete source.';
  const availability = lookup.importAvailability();
  const alternative =
    availability === "loaded"
      ? " If you need to retain the source first, use import_evidence_bundle with the originating bundle."
      : availability === "unloaded"
        ? ' If you need to retain the source first, call discover_tools with names: ["import_evidence_bundle"] to load it, then import the originating bundle.'
        : "";
  return `${reference}${alternative} Reduce the arguments, or restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS allowance.`;
};

export const mcpInputElementRefusal = (
  tool: string,
  diagnostic: string | undefined,
  maximumInputElements: number,
  lookup: McpEvidenceInputLookup,
) => {
  if (
    diagnostic !==
    `Invalid arguments for tool ${tool}: arguments contain more than the maximum of ${String(maximumInputElements)} elements`
  )
    return undefined;
  const limit = mcpInputElementLimit(maximumInputElements);
  return {
    operation: tool,
    reason:
      "The MCP tool arguments exceed the configured input element allowance; schema validation and tool execution did not start.",
    limits: { max_input_elements: limit.effective_value },
    options: {
      remediationAction: inputElementRecovery(
        tool,
        maximumInputElements,
        lookup,
      ),
      limit,
    },
  };
};
