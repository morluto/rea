import { getHeapStatistics } from "node:v8";
import { z } from "zod";

import {
  AnalysisOutputError,
  fixedCeilingConstraint,
  type AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { err, ok, type Result } from "../domain/result.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { isCanonicalKunaHexAddress } from "./KunaAddress.js";
import { parseKunaJson } from "./KunaJson.js";
import { KUNA_FUNCTION_TEXT_BYTES } from "./KunaLimits.js";

export const KUNA_FUNCTION_FLOW_OPERATION = "kuna:function-flow";

export interface KunaFlowEntry {
  readonly address: string;
  /** Inventory upper bound, used only to restrict the producer's byte window. */
  readonly size: number;
}

const U64_MAX = 0xffffffffffffffffn;
const address = z.string().refine(isCanonicalKunaHexAddress);
const count = z.int().nonnegative();
const addressFields = new Set(["address", "start", "range_end", "target"]);
const edgeGapKey = (reason: string, address: string, target: string | null) =>
  `${reason}:${address}:${target ?? ""}`;

const successorSchema = z.object({
  kind: z.enum(["branch", "fallthrough", "indirect", "unresolved"]),
  target: address.nullable(),
  target_hex: address.nullable(),
});

const issueLocation = { address, address_hex: address };
const issueSchema = z.discriminatedUnion("reason", [
  z.object({
    ...issueLocation,
    reason: z.literal("decode_error"),
    message: z.string().min(1),
  }),
  z.object({
    ...issueLocation,
    reason: z.enum([
      "instruction_limit",
      "overlapping_instruction",
      "unsupported_pcode_flow",
      "out_of_range",
      "indirect_branch",
    ]),
    target: address.nullable(),
    target_hex: address.nullable(),
  }),
]);

const flowSchema = z.object({
  binary: z.string(),
  kind: z.literal("flow"),
  start: address,
  start_hex: address,
  range_end: address,
  range_end_hex: address,
  target: z.object({
    name: z.string().nullable(),
    address,
    address_hex: address,
  }),
  complete: z.boolean(),
  instruction_count: count,
  notes: z.array(z.string()),
  issues: z.array(issueSchema),
  blocks: z.array(
    z.object({
      start: address,
      start_hex: address,
      successors: z.array(successorSchema),
      // Block ends come from instruction spans. The p-code and display text
      // are intentionally omitted from the normalized result.
      instructions: z
        .array(z.object({ ...issueLocation, size: z.int().positive() }))
        .min(1),
    }),
  ),
});

type FlowIssue =
  | Omit<
      Extract<z.infer<typeof issueSchema>, { reason: "decode_error" }>,
      "address_hex"
    >
  | Omit<
      Exclude<z.infer<typeof issueSchema>, { reason: "decode_error" }>,
      "address_hex" | "target_hex"
    >;
type FlowSuccessor = Omit<z.infer<typeof successorSchema>, "target_hex">;

interface FlowBlock {
  readonly start: string;
  readonly end: string;
  readonly successors: readonly FlowSuccessor[];
}

export interface KunaFunctionFlow {
  readonly sha256: string;
  readonly bytes: number;
  readonly start: string;
  readonly end: string;
  readonly scope: "bounded-reachability";
  readonly coverage: "complete-within-window" | "partial";
  readonly instructionCount: number;
  readonly notes: readonly string[];
  readonly issues: readonly FlowIssue[];
  readonly blocks: readonly FlowBlock[];
}

export const kunaFlowWindowEnd = (entry: KunaFlowEntry): bigint | null => {
  if (
    !isCanonicalKunaHexAddress(entry.address) ||
    !Number.isSafeInteger(entry.size) ||
    entry.size <= 0
  )
    return null;
  const end = BigInt(entry.address) + BigInt(entry.size);
  return end <= U64_MAX ? end : null;
};

const invalidFlow = (
  reason: string,
  exitCode: number | null | undefined,
  cause?: unknown,
) =>
  err(
    new AnalysisOutputError(KUNA_FUNCTION_FLOW_OPERATION, reason, {
      diagnostics: { exit_code: exitCode ?? null },
      ...(cause === undefined ? {} : { cause }),
    }),
  );

/** Admit only validated ranges and the producer's typed edges, within its walk window. */
export const parseKunaFunctionFlow = (
  text: string,
  input: string,
  entry: KunaFlowEntry,
  exitCode: number | null | undefined,
): Result<
  KunaFunctionFlow,
  AnalysisOutputError | AnalysisResourceConstraintError
> => {
  const bytes = Buffer.byteLength(text);
  if (bytes > KUNA_FUNCTION_TEXT_BYTES)
    return err(
      fixedCeilingConstraint(
        KUNA_FUNCTION_FLOW_OPERATION,
        "memory",
        "Kuna flow JSON exceeds the buffered document allowance.",
        {
          name: "Kuna function output",
          kind: "bytes",
          limit: KUNA_FUNCTION_TEXT_BYTES,
          unit: "bytes",
        },
      ),
    );

  // Reserve for the decoded JSON tree, schema projection and topology indexes
  // before allocating them. The subprocess separately caps buffered output.
  const requiredHeadroom = bytes * 24;
  const headroom = getHeapStatistics().total_available_size;
  if (requiredHeadroom > headroom)
    return err(
      parseLimitConstraint(
        KUNA_FUNCTION_FLOW_OPERATION,
        "memory",
        new ParseFailureError({
          kind: "limit",
          format: "kuna-flow",
          detail:
            "Insufficient heap headroom to parse Kuna's bounded flow output.",
          limit: {
            name: "kuna-flow-parse-heap-bytes",
            maximum: headroom,
            required: requiredHeadroom,
          },
        }),
        {
          measuredExhaustion: true,
          remediationAction:
            "Close other analysis sessions or start REA with a larger Node.js heap.",
        },
      ),
    );

  const invalid = (reason: string) => invalidFlow(reason, exitCode);
  let doc: z.infer<typeof flowSchema>;
  try {
    doc = flowSchema.parse(
      parseKunaJson(text, KUNA_FUNCTION_TEXT_BYTES, addressFields, "target"),
    );
  } catch (cause: unknown) {
    return invalidFlow(
      "Kuna flow did not match the JSON contract.",
      exitCode,
      cause,
    );
  }

  const start = BigInt(doc.start);
  const end = BigInt(doc.range_end);
  const requestedEnd = kunaFlowWindowEnd(entry);
  const inside = (address: string) =>
    BigInt(address) >= start && BigInt(address) < end;
  if (
    doc.binary !== input ||
    doc.start !== entry.address ||
    doc.start_hex !== doc.start ||
    doc.target.address !== doc.start ||
    doc.target.address_hex !== doc.start ||
    doc.range_end_hex !== doc.range_end ||
    requestedEnd === null ||
    end <= start ||
    end > requestedEnd
  )
    return invalid("Kuna flow names a different input or window.");
  if (doc.complete !== (doc.issues.length === 0))
    return invalid("Kuna flow completeness contradicts its reported issues.");

  const failed = new Set<string>();
  const reportedOverlap = new Set<string>();
  const instructionLimits = new Set<string>();
  const edgeIssues = new Set<string>();
  const issues: FlowIssue[] = [];
  for (const issue of doc.issues) {
    if (issue.address !== issue.address_hex || !inside(issue.address))
      return invalid("Kuna flow issue has an invalid source address.");
    if (issue.reason === "decode_error") {
      failed.add(issue.address);
      issues.push({
        reason: issue.reason,
        address: issue.address,
        message: issue.message,
      });
    } else {
      const target = issue.target;
      if (
        target !== issue.target_hex ||
        (issue.reason === "out_of_range"
          ? target === null || inside(target)
          : target !== null)
      )
        return invalid("Kuna flow issue has an invalid target address.");
      switch (issue.reason) {
        case "overlapping_instruction":
          reportedOverlap.add(issue.address);
          break;
        case "instruction_limit":
          instructionLimits.add(issue.address);
          break;
        default:
          edgeIssues.add(edgeGapKey(issue.reason, issue.address, target));
      }
      issues.push({ reason: issue.reason, address: issue.address, target });
    }
  }
  if (exitCode !== (failed.size > 0 ? 1 : 0))
    return invalid("Kuna flow exit status contradicts its decode result.");

  const blocks = new Map<string, FlowBlock>();
  const instructions = new Set<string>();
  const edgeGaps = new Set<string>();
  let previousStart = start - 1n;
  let furthestEnd = start;
  let overlap = false;
  for (const block of doc.blocks) {
    const blockStart = BigInt(block.start);
    if (
      !inside(block.start) ||
      block.start !== block.start_hex ||
      blockStart <= previousStart
    )
      return invalid("Kuna flow block starts are invalid or unordered.");
    previousStart = blockStart;
    let cursor = blockStart;
    for (const insn of block.instructions) {
      if (
        insn.address !== insn.address_hex ||
        BigInt(insn.address) !== cursor ||
        instructions.has(insn.address) ||
        failed.has(insn.address)
      )
        return invalid("Kuna flow instructions contradict their block range.");
      instructions.add(insn.address);
      cursor += BigInt(insn.size);
      if (cursor > end)
        return invalid("Kuna flow instruction crosses its window.");
    }
    overlap ||= blockStart < furthestEnd;
    if (cursor > furthestEnd) furthestEnd = cursor;

    const successors: FlowSuccessor[] = [];
    const terminal = block.instructions.at(-1)!.address;
    for (const { kind, target, target_hex } of block.successors) {
      if (
        target !== target_hex ||
        (kind === "branch" || kind === "fallthrough") !== (target !== null) ||
        (kind === "fallthrough" && target !== null && BigInt(target) !== cursor)
      )
        return invalid(
          "Kuna flow successor contradicts its block range or kind.",
        );
      if (target !== null && !inside(target))
        edgeGaps.add(edgeGapKey("out_of_range", terminal, target));
      if (kind === "indirect")
        edgeGaps.add(edgeGapKey("indirect_branch", terminal, null));
      if (kind === "unresolved")
        edgeGaps.add(edgeGapKey("unsupported_pcode_flow", terminal, null));
      successors.push({ kind, target });
    }
    blocks.set(block.start, {
      start: block.start,
      end: `0x${cursor.toString(16)}`,
      successors,
    });
  }
  if (
    instructions.size !== doc.instruction_count ||
    overlap !== reportedOverlap.size > 0 ||
    [...reportedOverlap].some((address) => !instructions.has(address))
  )
    return invalid(
      "Kuna flow instruction counts or overlap diagnostics disagree with its ranges.",
    );

  if (
    edgeIssues.size !== edgeGaps.size ||
    [...edgeIssues].some((key) => !edgeGaps.has(key))
  )
    return invalid(
      "Kuna flow successor gaps disagree with its reported issues.",
    );

  const pending = new Set([doc.start]);
  const missing = new Set<string>();
  for (const next of pending) {
    const block = blocks.get(next);
    if (block === undefined) {
      if (
        instructions.has(next) ||
        (!failed.has(next) && instructionLimits.size === 0)
      )
        return invalid("Kuna flow has an unexplained missing successor block.");
      missing.add(next);
      continue;
    }
    for (const { target } of block.successors)
      if (target !== null && inside(target)) pending.add(target);
  }
  if (pending.size - missing.size !== blocks.size)
    return invalid("Kuna flow includes blocks unreachable from its entry.");
  if (
    [...failed, ...instructionLimits].some((address) => !missing.has(address))
  )
    return invalid(
      "Kuna flow reports a decode or instruction limit away from a reachable gap.",
    );

  return ok({
    bytes,
    sha256: sha256Hex(text),
    start: doc.start,
    end: doc.range_end,
    scope: "bounded-reachability",
    coverage: doc.complete ? "complete-within-window" : "partial",
    instructionCount: instructions.size,
    notes: doc.notes,
    issues,
    blocks: [...blocks.values()],
  });
};
