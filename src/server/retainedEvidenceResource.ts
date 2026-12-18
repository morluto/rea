import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
  type ReadResourceResult,
  type ResourceLink,
} from "@modelcontextprotocol/server";

import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import { nodeStringCeilingRecovery } from "../config/mcpResponseBudget.js";
import type { Evidence } from "../domain/evidence.js";
import { jsonParts } from "../domain/jsonSerialization.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../domain/analysisView/analysisViewErrors.js";
import {
  MCP_RESULT_STRING_LIMIT,
  NODE_MAX_STRING_LENGTH,
} from "./toolResultEncoding.js";

export const RETAINED_EVIDENCE_RESOURCE = "retained-evidence";

const URI_PREFIX = "rea://evidence/";
const MIME_TYPE = "application/json";

export const retainedEvidenceUri = (evidenceId: string): string =>
  `${URI_PREFIX}${encodeURIComponent(evidenceId)}`;

const READ_ENVELOPE_BYTES = 1_024;

export const retainedEvidencePagingCall = (evidenceId: string) => ({
  operation: INSPECT_ANALYSIS_VIEW_OPERATION,
  arguments: {
    source: { kind: "retained-evidence", evidence_id: evidenceId },
    view: { kind: "evidence-json", offset: 0 },
    retain_page: false,
  },
});

const measureRetainedEvidenceRead = (
  evidence: Evidence,
  budgetBytes: number,
  stringLimit: number,
  parts?: string[],
): "receive-buffer" | "string-length" | undefined => {
  let bytes = READ_ENVELOPE_BYTES;
  let codeUnits = READ_ENVELOPE_BYTES;
  for (const part of jsonParts(evidence)) {
    if (part.includes('"') || part.includes("\\")) {
      const escaped = JSON.stringify(part);
      bytes += Buffer.byteLength(escaped, "utf8") - 2;
      codeUnits += escaped.length - 2;
    } else {
      bytes += Buffer.byteLength(part, "utf8");
      codeUnits += part.length;
    }
    if (codeUnits > stringLimit) return "string-length";
    if (bytes > budgetBytes) return "receive-buffer";
    parts?.push(part);
  }
  return undefined;
};

export const retainedEvidenceReadFits = (
  evidence: Evidence,
  budgetBytes: number,
  stringLimit = MCP_RESULT_STRING_LIMIT,
): boolean =>
  measureRetainedEvidenceRead(evidence, budgetBytes, stringLimit) === undefined;

export const readRetainedEvidenceResource = (
  uri: URL,
  evidenceId: string,
  lookup: EvidenceLookup | undefined,
  budgetBytes: number,
  stringLimit = MCP_RESULT_STRING_LIMIT,
): ReadResourceResult => {
  const evidence = lookup?.(evidenceId);
  if (evidence === undefined)
    throw new ResourceNotFoundError(
      uri.href,
      `Evidence ${evidenceId} is not retained in this MCP session. Only Evidence retained by this session can be read, and a session reset clears it; call get_evidence_bundle with detail summary to list what is retained.`,
    );
  const parts: string[] = [];
  const constraint = measureRetainedEvidenceRead(
    evidence,
    budgetBytes,
    stringLimit,
    parts,
  );
  if (constraint !== undefined)
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      `${
        constraint === "string-length"
          ? `Evidence ${evidenceId} is longer than one MCP response can hold. ${nodeStringCeilingRecovery(stringLimit, NODE_MAX_STRING_LENGTH)}`
          : `Evidence ${evidenceId} is larger than one MCP response on this connection (${String(budgetBytes)} bytes).`
      } Page its exact JSON with next, an inspect_analysis_view evidence-json cursor, following coverage.next_offset.`,
      {
        uri: uri.href,
        reason: "response-budget",
        constraint,
        result_budget_bytes: budgetBytes,
        next: retainedEvidencePagingCall(evidenceId),
      },
    );
  const text = parts.join("");
  return { contents: [{ uri: uri.href, mimeType: MIME_TYPE, text }] };
};

const decodeEvidenceId = (uri: URL, raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch (cause: unknown) {
    if (!(cause instanceof URIError)) throw cause;
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Resource URI ${uri.href} is not valid percent-encoding.`,
      { uri: uri.href, reason: "invalid_uri" },
    );
  }
};

export const registerRetainedEvidenceResource = (
  server: McpServer,
  read: () => {
    readonly lookup: EvidenceLookup | undefined;
    readonly budgetBytes: number;
  },
): void => {
  server.registerResource(
    RETAINED_EVIDENCE_RESOURCE,
    new ResourceTemplate(`${URI_PREFIX}{evidence_id}`, { list: undefined }),
    {
      title: "Retained Evidence",
      description:
        "The exact JSON of one Evidence record this session retains. Tool results link the complete record they summarized; inspect_analysis_view pages the same record.",
      mimeType: MIME_TYPE,
    },
    (uri, variables) => {
      const { lookup, budgetBytes } = read();
      const id = variables.evidence_id;
      return readRetainedEvidenceResource(
        uri,
        typeof id === "string" ? decodeEvidenceId(uri, id) : "",
        lookup,
        budgetBytes,
      );
    },
  );
};

export const retainedEvidenceLink = (
  evidence: Evidence,
  completeBytes: number,
  budgetBytes: number,
): ResourceLink | undefined =>
  completeBytes <= budgetBytes &&
  (completeBytes <=
    (Math.min(budgetBytes, MCP_RESULT_STRING_LIMIT) - READ_ENVELOPE_BYTES) /
      2 ||
    retainedEvidenceReadFits(evidence, budgetBytes))
    ? {
        type: "resource_link",
        uri: retainedEvidenceUri(evidence.evidence_id),
        name: "complete-evidence",
        title: `Complete ${evidence.operation} Evidence (${String(completeBytes)} bytes)`,
        mimeType: MIME_TYPE,
        size: completeBytes,
      }
    : undefined;
