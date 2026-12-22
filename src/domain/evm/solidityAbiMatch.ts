import { z } from "zod";

import { bufferView } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { err, ok, type Result } from "../result.js";
import {
  parseSolidityAbi,
  type AbiItem,
  type AbiParameter,
} from "./solidityAbi.js";
import {
  abiContentSchemas,
  abiDecodedShape,
  decodeAbiParameters,
  chargeAbiLabel,
} from "./solidityAbiDecode.js";

const SELECTOR_BYTES = 4;
const PANIC_REASONS: Readonly<Record<string, string>> = {
  "0": "generic compiler-inserted panic",
  "1": "assert failed",
  "17": "arithmetic overflow or underflow",
  "18": "division or modulo by zero",
  "33": "invalid enum conversion",
  "34": "incorrectly encoded storage byte array",
  "49": "pop on an empty array",
  "50": "array index out of bounds",
  "65": "excessive memory allocation",
  "81": "call to an uninitialized internal function",
};

export const abiSelectorSchema = z.string().regex(/^0x[0-9a-f]{8}$/);

const indexedValueSchema = z.strictObject({
  topic: z.int().min(0).max(3),
  path: z.string().min(1),
  type: z.string().min(1),
  content: z.discriminatedUnion("kind", [
    ...abiContentSchemas,
    z.strictObject({
      kind: z.literal("indexed_hash"),
      value: z.string().regex(/^0x[0-9a-f]{64}$/),
    }),
  ]),
});
type IndexedValue = z.output<typeof indexedValueSchema>;

const abiCandidateSchema = z.strictObject({
  source: z.enum(["caller_abi", "solidity_builtin"]),
  abi_index: z.int().nonnegative().nullable(),
  kind: z.enum(["function", "error", "event"]),
  signature: z.string().min(1),
  identified_by: z.enum([
    "selector",
    "topic0",
    "topic_count",
    "caller_signature",
  ]),
  ...abiDecodedShape,
  status: z.enum(["decoded", "malformed", "topic_count_mismatch"]),
  indexed: z.array(indexedValueSchema),
  panic_reason: z.string().min(1).nullable(),
});
type AbiCandidate = z.output<typeof abiCandidateSchema>;

export const abiPayloadMatchShape = {
  selector: abiSelectorSchema.nullable(),
  match: z.enum(["none", "unique", "ambiguous"]),
  ambiguous: z.boolean(),
  unmatched: z
    .strictObject({
      reason: z.enum([
        "empty_calldata",
        "empty_revert",
        "shorter_than_selector",
        "unmatched_selector",
        "unmatched_custom_error",
        "unmatched_event",
      ]),
      raw: z.string().regex(/^0x(?:[0-9a-f]{2})*$/),
    })
    .nullable(),
  candidates: z.array(abiCandidateSchema),
};
const abiPayloadMatchSchema = z.strictObject(abiPayloadMatchShape);
type AbiPayloadMatch = z.output<typeof abiPayloadMatchSchema>;
type UnmatchedReason = NonNullable<AbiPayloadMatch["unmatched"]>["reason"];

export type AbiPayloadSelection =
  | { readonly role: "calldata" | "revert_data" }
  | { readonly role: "return_data"; readonly function: string }
  | { readonly role: "event_log"; readonly topics: readonly string[] };

export type AbiPayloadFailure =
  | "function_not_in_abi"
  | "function_outputs_unusable";

type AbiFunction = Extract<AbiItem, { kind: "function" }>;
type AbiError = Extract<AbiItem, { kind: "error" }>;
type AbiEvent = Extract<AbiItem, { kind: "event" }>;

const builtinErrors = (): readonly AbiError[] => {
  const abi = parseSolidityAbi(
    JSON.stringify([
      {
        type: "error",
        name: "Error",
        inputs: [{ name: "message", type: "string" }],
      },
      {
        type: "error",
        name: "Panic",
        inputs: [{ name: "code", type: "uint256" }],
      },
    ]),
  );
  return abi.ok ? abi.value.items.filter((item) => item.kind === "error") : [];
};

const candidate = (
  budget: Budget,
  item: AbiItem,
  facts: Pick<
    AbiCandidate,
    "identified_by" | "status" | "values" | "notes" | "indexed"
  >,
): AbiCandidate => {
  chargeAbiLabel(budget, item.signature.length);
  return {
    source: "caller_abi",
    abi_index: item.abiIndex,
    kind: item.kind,
    signature: item.signature,
    ...facts,
    panic_reason: null,
  };
};

const matched = (
  selector: string | null,
  candidates: AbiCandidate[],
  payload: Uint8Array,
  reason: UnmatchedReason,
): AbiPayloadMatch => {
  const match =
    candidates.length === 0
      ? "none"
      : candidates.length === 1
        ? "unique"
        : "ambiguous";
  return {
    selector,
    match,
    ambiguous: match === "ambiguous",
    unmatched:
      match === "none"
        ? { reason, raw: `0x${bufferView(payload).toString("hex")}` }
        : null,
    candidates,
  };
};

const panicReason = ({ values }: Pick<AbiCandidate, "values">) => {
  const content = values[0]?.content;
  return content?.kind === "integer"
    ? (PANIC_REASONS[content.value] ?? null)
    : null;
};

const decodeSelected = (
  budget: Budget,
  items: readonly AbiItem[],
  payload: Uint8Array,
  role: "calldata" | "revert_data",
): AbiPayloadMatch => {
  const calldata = role === "calldata";
  if (payload.length < SELECTOR_BYTES)
    return matched(
      null,
      [],
      payload,
      payload.length > 0
        ? "shorter_than_selector"
        : calldata
          ? "empty_calldata"
          : "empty_revert",
    );
  const selector = `0x${bufferView(payload).toString("hex", 0, SELECTOR_BYTES)}`;
  const selects = <Item extends AbiFunction | AbiError>(item: Item) =>
    item.selector === selector;
  const builtin = calldata ? [] : builtinErrors().filter(selects);
  const declared = items.filter(
    (item) => item.kind === (calldata ? "function" : "error") && selects(item),
  );
  const decode = (item: AbiItem): AbiCandidate =>
    candidate(budget, item, {
      identified_by: "selector",
      ...decodeAbiParameters(item.inputs, payload, SELECTOR_BYTES, budget),
      indexed: [],
    });
  const candidates = [
    ...builtin.map((item) => {
      const decoded = decode(item);
      return {
        ...decoded,
        source: "solidity_builtin" as const,
        abi_index: null,
        panic_reason: item.name === "Panic" ? panicReason(decoded) : null,
      };
    }),
    ...declared.map(decode),
  ];
  return matched(
    selector,
    candidates,
    payload,
    calldata ? "unmatched_selector" : "unmatched_custom_error",
  );
};

const decodeIndexed = (
  budget: Budget,
  parameter: AbiParameter,
  topic: number,
  value: string,
): IndexedValue => {
  const { key: path, type } = parameter;
  if (type.dynamic || type.kind === "array" || type.kind === "tuple")
    return {
      topic,
      path,
      type: type.canonical,
      content: { kind: "indexed_hash", value },
    };
  const { values } = decodeAbiParameters(
    [parameter],
    Buffer.from(value.slice(2), "hex"),
    0,
    budget,
  );
  return {
    topic,
    path,
    type: type.canonical,
    content: values[0]?.content ?? { kind: "undecoded", reason: "truncated" },
  };
};

const decodeEvent = (
  budget: Budget,
  event: AbiEvent,
  topics: readonly string[],
  payload: Uint8Array,
): AbiCandidate => {
  const identified_by = event.topic0 === null ? "topic_count" : "topic0";
  const firstIndexed = event.topic0 === null ? 0 : 1;
  const parameters = event.inputs.filter(({ indexed }) => indexed);
  if (parameters.length !== topics.length - firstIndexed)
    return candidate(budget, event, {
      identified_by,
      status: "topic_count_mismatch",
      values: [],
      notes: [],
      indexed: [],
    });
  const indexed = parameters.map((parameter, index) => {
    const topic = firstIndexed + index;
    return decodeIndexed(budget, parameter, topic, topics[topic]!);
  });
  const decoded = decodeAbiParameters(
    event.inputs.filter((parameter) => !parameter.indexed),
    payload,
    0,
    budget,
  );
  const malformed = indexed.some(({ content }) => content.kind === "undecoded");
  return candidate(budget, event, {
    identified_by,
    ...decoded,
    status: malformed ? "malformed" : decoded.status,
    indexed,
  });
};

const decodeEventLog = (
  budget: Budget,
  items: readonly AbiItem[],
  payload: Uint8Array,
  selectedTopics: readonly string[],
): AbiPayloadMatch => {
  const topics = selectedTopics.map((topic) => topic.toLowerCase());
  const events = items.filter((item) => item.kind === "event");
  const named = events.filter(
    ({ topic0 }) => topic0 !== null && topic0 === topics[0],
  );
  const selected =
    named.length > 0
      ? named
      : events.filter(
          ({ topic0, inputs }) =>
            topic0 === null &&
            inputs.filter(({ indexed }) => indexed).length === topics.length,
        );
  return matched(
    null,
    selected.map((event) => decodeEvent(budget, event, topics, payload)),
    payload,
    "unmatched_event",
  );
};

export const matchAbiPayload = (
  items: readonly AbiItem[],
  payload: Uint8Array,
  selection: AbiPayloadSelection,
  maximumWords: number,
): Result<AbiPayloadMatch, AbiPayloadFailure> => {
  const budget = new Budget(maximumWords);
  switch (selection.role) {
    case "calldata":
    case "revert_data":
      return ok(decodeSelected(budget, items, payload, selection.role));
    case "event_log":
      return ok(decodeEventLog(budget, items, payload, selection.topics));
    case "return_data": {
      const functions = items
        .filter((item) => item.kind === "function")
        .filter(({ signature }) => signature === selection.function);
      if (functions.length === 0) return err("function_not_in_abi");
      const candidates = functions.flatMap((item) =>
        item.outputs.ok
          ? [
              candidate(budget, item, {
                identified_by: "caller_signature",
                ...decodeAbiParameters(item.outputs.value, payload, 0, budget),
                indexed: [],
              }),
            ]
          : [],
      );
      return candidates.length === 0
        ? err("function_outputs_unusable")
        : ok(matched(null, candidates, payload, "unmatched_selector"));
    }
  }
};
