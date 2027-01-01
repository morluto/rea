import { setImmediate } from "node:timers/promises";

import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type ReadResourceResult,
  type ResourceLink,
} from "@modelcontextprotocol/server";

import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import { nodeStringCeilingRecovery } from "../config/mcpResponseBudget.js";
import type { Evidence } from "../domain/evidence.js";
import { isImmutableJsonSnapshot } from "../domain/immutableJson.js";
import { jsonParts } from "../domain/jsonSerialization.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../domain/analysisView/analysisViewErrors.js";
import { MAXIMUM_EVIDENCE_JSON_PAGE_CODE_UNITS } from "../domain/analysisView/evidenceJsonView.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import type { RequestTrackingMcpServer } from "./RequestTrackingMcpServer.js";
import { fitsMcpInputLimit } from "./mcpRecoveryAdmission.js";
import {
  MCP_RESULT_STRING_LIMIT,
  NODE_MAX_STRING_LENGTH,
} from "./toolResultEncoding.js";

export const RETAINED_EVIDENCE_RESOURCE = "retained-evidence";

const URI_PREFIX = "rea://evidence/";
export const RETAINED_EVIDENCE_URI_TEMPLATE = `${URI_PREFIX}{evidence_id}`;
const MIME_TYPE = "application/json";

export const retainedEvidenceUri = (evidenceId: string): string =>
  `${URI_PREFIX}${encodeURIComponent(evidenceId)}`;

const READ_ENVELOPE_BYTES = 1_024;
const READ_YIELD_BYTES = 64 * 1_024;

export const retainedEvidencePagingCall = (evidenceId: string) =>
  ({
    operation: INSPECT_ANALYSIS_VIEW_OPERATION,
    arguments: {
      source: { kind: "retained-evidence", evidence_id: evidenceId },
      view: { kind: "evidence-json", offset: 0 },
      retain_page: false,
    },
  }) as const;

export interface RetainedRecoveryTools {
  readonly page: boolean;
  readonly exportBundle: boolean;
  readonly maximumInputElements?: number;
}

export const DEFAULT_RETAINED_RECOVERY_TOOLS: RetainedRecoveryTools =
  Object.freeze({ page: true, exportBundle: true });

const pagingArguments = retainedEvidencePagingCall("").arguments;

export const canPageRetainedEvidence = (
  tools: RetainedRecoveryTools,
): boolean =>
  tools.page && fitsMcpInputLimit(pagingArguments, tools.maximumInputElements);

export const retainedEvidenceRecovery = (
  evidenceId: string,
  tools: RetainedRecoveryTools = DEFAULT_RETAINED_RECOVERY_TOOLS,
) => {
  if (canPageRetainedEvidence(tools)) {
    const canSetPageLimit = fitsMcpInputLimit(
      { ...pagingArguments, view: { ...pagingArguments.view, limit: 1 } },
      tools.maximumInputElements,
    );
    return {
      next: retainedEvidencePagingCall(evidenceId),
      guidance: `Call inspect_analysis_view with the supplied continuation arguments to page the exact JSON of the retained Evidence. Follow coverage.next_offset and join the pages in offset order.${
        canSetPageLimit
          ? ` Set view.limit, at most ${String(MAXIMUM_EVIDENCE_JSON_PAGE_CODE_UNITS)} UTF-16 code units, for fewer and larger pages.`
          : ""
      }`,
    };
  }
  if (tools.exportBundle)
    return {
      next: { operation: "export_evidence_bundle" as const },
      guidance:
        "Choose an output path and call export_evidence_bundle with that path to save the complete retained Evidence.",
    };
  return {
    next: undefined,
    guidance: tools.page
      ? `The Evidence remains retained in this session. This connection's input allowance (${String(tools.maximumInputElements)} elements) cannot fit Evidence paging, and its tool catalog omits bundle export.`
      : "The Evidence remains retained in this session. The current tool catalog omits Evidence paging and bundle export.",
  };
};

const retainedReadSizes = new WeakMap<
  Evidence,
  {
    readonly bytes: number;
    readonly codeUnits: number;
    readonly sourceBytes: number;
  }
>();

function* measureRetainedEvidenceRead(
  evidence: Evidence,
  budgetBytes: number,
  stringLimit: number,
  parts?: string[],
): Generator<void, number | "receive-buffer" | "string-length"> {
  const known = retainedReadSizes.get(evidence);
  const fits =
    known !== undefined &&
    known.bytes <= budgetBytes &&
    known.codeUnits <= stringLimit;
  if (fits && parts === undefined) return known.sourceBytes;
  const yieldBytes = fits ? READ_YIELD_BYTES / 2 : READ_YIELD_BYTES;
  let bytes = READ_ENVELOPE_BYTES;
  let codeUnits = READ_ENVELOPE_BYTES;
  let sourceBytes = 0;
  let nextYield = bytes + yieldBytes;
  for (const part of jsonParts(evidence)) {
    const partBytes = Buffer.byteLength(part, "utf8");
    sourceBytes += partBytes;
    if (!fits && (part.includes('"') || part.includes("\\"))) {
      const escaped = JSON.stringify(part);
      bytes += Buffer.byteLength(escaped, "utf8") - 2;
      codeUnits += escaped.length - 2;
    } else {
      bytes += partBytes;
      codeUnits += part.length;
    }
    if (codeUnits > stringLimit) return "string-length";
    if (bytes > budgetBytes) return "receive-buffer";
    parts?.push(part);
    if (bytes >= nextYield) {
      nextYield = bytes + yieldBytes;
      yield;
    }
  }
  if (!fits && isImmutableJsonSnapshot(evidence))
    retainedReadSizes.set(evidence, { bytes, codeUnits, sourceBytes });
  return sourceBytes;
}

const finishCooperatively = async <T>(
  measurement: Generator<void, T | undefined>,
  signal?: AbortSignal,
  { checkCancellationOnCompletion = false } = {},
): Promise<T | undefined> => {
  signal?.throwIfAborted();
  let step = measurement.next();
  try {
    while (!step.done) {
      await setImmediate();
      signal?.throwIfAborted();
      step = measurement.next();
    }
    if (checkCancellationOnCompletion && signal !== undefined) {
      await dispatchQueuedInterrupts();
      signal.throwIfAborted();
    }
    return step.value;
  } finally {
    measurement.return(undefined);
  }
};

interface RetainedEvidenceReadOptions {
  readonly lookup: EvidenceLookup | undefined;
  readonly budgetBytes: number;
  readonly stringLimit?: number | undefined;
  readonly recovery?: (
    evidenceId: string,
  ) => ReturnType<typeof retainedEvidenceRecovery>;
  readonly listBundle?: boolean;
}

export const readRetainedEvidenceResource = async (
  uri: URL,
  evidenceId: string,
  {
    lookup,
    budgetBytes,
    stringLimit = MCP_RESULT_STRING_LIMIT,
    recovery = retainedEvidenceRecovery,
    listBundle = true,
  }: RetainedEvidenceReadOptions,
  signal: AbortSignal,
): Promise<ReadResourceResult> => {
  signal.throwIfAborted();
  const evidence = lookup?.(evidenceId);
  if (evidence === undefined)
    throw new ResourceNotFoundError(
      uri.href,
      `Evidence ${evidenceId} is not retained in this MCP session. Only Evidence retained by this session can be read, and a session reset clears it.${
        listBundle
          ? " Call get_evidence_bundle with detail summary to list what is retained."
          : ""
      }`,
    );
  const parts: string[] = [];
  const measured = await finishCooperatively(
    measureRetainedEvidenceRead(evidence, budgetBytes, stringLimit, parts),
    signal,
    { checkCancellationOnCompletion: true },
  );
  if (typeof measured === "string") {
    const { next, guidance } = recovery(evidenceId);
    const nextStep =
      next?.operation === INSPECT_ANALYSIS_VIEW_OPERATION
        ? "Page its exact JSON with next, an inspect_analysis_view evidence-json cursor, following coverage.next_offset."
        : guidance;
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      `${
        measured === "string-length"
          ? `Evidence ${evidenceId} is longer than one MCP response can hold. ${nodeStringCeilingRecovery(stringLimit, NODE_MAX_STRING_LENGTH)}`
          : `Evidence ${evidenceId} is larger than one MCP response on this connection (${String(budgetBytes)} bytes).`
      } ${nextStep}`,
      {
        uri: uri.href,
        reason: "response-budget",
        constraint: measured,
        result_budget_bytes: budgetBytes,
        ...(next === undefined ? {} : { next }),
      },
    );
  }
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
  server: RequestTrackingMcpServer,
  read: () => RetainedEvidenceReadOptions,
): void => {
  server.registerResource(
    RETAINED_EVIDENCE_RESOURCE,
    new ResourceTemplate(RETAINED_EVIDENCE_URI_TEMPLATE, { list: undefined }),
    {
      title: "Retained Evidence",
      description:
        "The exact JSON of one Evidence record this session retains. Tool results link the complete record they summarized.",
      mimeType: MIME_TYPE,
    },
    (uri, variables, { mcpReq: { signal } }) => {
      const id = variables.evidence_id;
      return server.runRequest(signal, () =>
        readRetainedEvidenceResource(
          uri,
          typeof id === "string" ? decodeEvidenceId(uri, id) : "",
          read(),
          signal,
        ),
      );
    },
  );
};

function* retainedEvidenceLinkSteps(
  evidence: Evidence,
  completeBytes: number | undefined,
  budgetBytes: number,
): Generator<void, ResourceLink | undefined> {
  if (completeBytes !== undefined && completeBytes > budgetBytes)
    return undefined;
  const bounds = Math.min(budgetBytes, MCP_RESULT_STRING_LIMIT);
  if (
    completeBytes === undefined ||
    completeBytes > (bounds - READ_ENVELOPE_BYTES) / 2
  ) {
    const measured = yield* measureRetainedEvidenceRead(
      evidence,
      budgetBytes,
      MCP_RESULT_STRING_LIMIT,
    );
    if (typeof measured !== "number") return undefined;
    completeBytes ??= measured;
  }
  return {
    type: "resource_link",
    uri: retainedEvidenceUri(evidence.evidence_id),
    name: "complete-evidence",
    title: `Complete ${evidence.operation} Evidence (${String(completeBytes)} bytes)`,
    mimeType: MIME_TYPE,
    size: completeBytes,
  };
}

export const retainedEvidenceLinkCooperatively = (
  evidence: Evidence,
  completeBytes: number | undefined,
  budgetBytes: number,
  signal?: AbortSignal,
): Promise<ResourceLink | undefined> =>
  finishCooperatively(
    retainedEvidenceLinkSteps(evidence, completeBytes, budgetBytes),
    signal,
  );
