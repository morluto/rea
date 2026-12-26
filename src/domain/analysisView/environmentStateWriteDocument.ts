import { jsonTextCodeUnits } from "../jsonSerialization.js";
import type { JsonValue } from "../jsonValue.js";
import {
  at as valueAt,
  isObject,
  requestJson,
  pathSegmentMatches,
  pointerTo,
  same,
  segmentsOf,
  type JsonObject,
} from "./environmentStateRules.js";
import {
  documentBodyProblem,
  writtenDocument,
} from "./environmentStateWriteApply.js";
import { documentTarget } from "./environmentStateWriteChecks.js";
import {
  built,
  callOf,
  fail,
  refuse,
  retainFixed,
  UNKNOWN,
  type EffectContext,
  type EffectResult,
  type WriteDraft,
  type WriteStep,
} from "./environmentStateWriteEffects.js";
import { documentPointerOf } from "./environmentStateWriteExplain.js";

const namesDocument = (path: string, held: string): boolean => {
  const written = segmentsOf(path);
  const recorded = segmentsOf(held);
  return (
    written.length === recorded.length &&
    recorded.every((segment, index) =>
      pathSegmentMatches(segment, written[index]!),
    )
  );
};

const writePointer = (
  draft: WriteDraft,
  value: JsonValue,
  body: JsonObject,
): string | undefined =>
  built(draft)
    ? draft.plan.observation?.pointer
    : documentPointerOf(value, body);

const writtenPointers = (
  draft: WriteDraft,
  body: JsonObject,
  values: { readonly before: JsonValue; readonly after: JsonValue },
): readonly string[] | undefined => {
  const at = draft.plan.observation?.pointer ?? "";
  if (draft.plan.merge === "merge")
    return Object.keys(body).map((member) => `${at}${pointerTo(member)}`);
  const members = new Set(
    [values.before, values.after].flatMap((value) => {
      const object = valueAt(value, at);
      return isObject(object) ? Object.keys(object) : [];
    }),
  );
  if (members.size === 0) return at === "" ? undefined : [at];
  return [...members].map((member) => `${at}${pointerTo(member)}`);
};

const buildDocument = (
  draft: WriteDraft,
  step: WriteStep,
  evidence: { readonly pointer: string; readonly body: JsonObject },
): void => {
  const { ordinal } = step.record;
  Object.assign(draft.plan, {
    exemplar_ordinal: ordinal,
    observation: { ordinal, pointer: evidence.pointer },
    merge: step.tool.method === "PUT" ? "replace" : "merge",
    body: {
      accepted: Object.keys(evidence.body),
      fixed: [],
      required: [],
      identity: null,
      kinds: [],
    },
  });
};

export const applyDocument = (
  context: EffectContext,
  draft: WriteDraft,
  step: WriteStep,
): EffectResult => {
  const tool = draft.plan.target!;
  const initial = context.initialDocument(tool);
  if (initial !== undefined && !namesDocument(step.record.path, initial.path))
    return UNKNOWN;
  const value = context.state.document(tool);
  const parsed = step.pinned
    ? requestJson(context.io.requestBody(step.record.ordinal))
    : undefined;
  const body = isObject(parsed) ? parsed : undefined;
  const pointer =
    value === undefined || body === undefined
      ? undefined
      : writePointer(draft, value, body);
  if (step.observeOnly || pointer === undefined) {
    fail(draft, step, body === undefined ? "body-unusable" : "no-observation");
    return UNKNOWN;
  }
  if (!built(draft)) buildDocument(draft, step, { pointer, body: body! });
  const call = callOf(step, body!);
  if (
    documentBodyProblem(draft.plan, call, {
      initial: initial?.value,
      current: value!,
    }) !== undefined
  ) {
    refuse(draft, step, "unexplained-change");
    return UNKNOWN;
  }
  const written = writtenDocument(draft.plan, value!, call);
  if (!written.ok) {
    refuse(draft, step, "no-observation");
    return UNKNOWN;
  }
  const { ordinal } = step.record;
  draft.plan.response ??= context.io.withBody(ordinal, (response) => {
    const shape = context.io.emptyResponse(ordinal)
      ? "empty"
      : response !== undefined && same(response, written.value)
        ? "entity"
        : "recorded";
    if (
      shape === "recorded" &&
      response !== undefined &&
      same(response, body!)
    ) {
      const fixed = Object.entries(body!).map(([member, sent]) => ({
        member,
        sent,
      }));
      retainFixed(context.io, fixed);
      draft.plan.body = {
        ...draft.plan.body!,
        accepted: [],
        fixed,
        required: Object.keys(body!),
      };
    }
    return { ordinal, shape, pointer: null };
  });
  context.io.retain(64 + jsonTextCodeUnits(written.value) * 2);
  context.state.setDocument(tool, written.value);
  const fields = writtenPointers(draft, body!, {
    before: value!,
    after: written.value,
  });
  const replaced = draft.plan.merge === "merge" ? undefined : pointer;
  return {
    kind: "applied",
    targets: [documentTarget(tool)],
    ...(fields === undefined ? {} : { fields, pointers: true }),
    ...(fields === undefined || replaced === undefined
      ? {}
      : { overwrites: [replaced] }),
  };
};
