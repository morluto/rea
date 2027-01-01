import {
  at,
  isObject,
  type StateEntity,
  type StateView,
} from "./environmentStateRules.js";
import { laterItemFields } from "./environmentStateWriteApply.js";
import type { WriteDraft, WriteIo } from "./environmentStateWriteEffects.js";
import type { StateWritePlan } from "./environmentStateWriteRules.js";
import { requireStampMembers } from "./environmentStateWriteStamps.js";

const renders = (
  plan: StateWritePlan,
  input: {
    readonly io: WriteIo;
    readonly entities: readonly StateEntity[];
    readonly views: ReadonlyMap<string, StateView>;
  },
): boolean => {
  const { response } = plan;
  if (
    (plan.effect !== "update" && plan.effect !== "delete") ||
    response?.shape !== "entity"
  )
    return true;
  const shown = input.io.withBody(response.ordinal, (body) => {
    const object =
      body === undefined ? undefined : at(body, response.pointer ?? "");
    return isObject(object) ? Object.keys(object) : undefined;
  });
  const written = new Set(
    plan.effect === "update"
      ? plan.rules.flatMap((rule) =>
          rule.rule === "increment" ? [] : [rule.field],
        )
      : [],
  );
  const later = laterItemFields(
    input.views.values(),
    input.entities,
    plan.target,
  );
  return (
    shown === undefined ||
    input.entities.some(
      (entity) =>
        entity.type === plan.target &&
        shown.every(
          (field) =>
            Object.hasOwn(entity.fields, field) ||
            written.has(field) ||
            later.has(field),
        ),
    )
  );
};

export const noteNumericReceipt = (
  draft: WriteDraft,
  io: WriteIo,
  ordinal: number,
  id: string,
): void => {
  const { effect, response } = draft.plan;
  if (
    (effect !== "update" && effect !== "delete") ||
    response?.shape !== "identity" ||
    !response.pointer ||
    (ordinal !== response.ordinal && draft.numericReceipt === undefined)
  )
    return;
  const pointer = response.pointer;
  const value = io.withBody(ordinal, (body) =>
    body === undefined ? undefined : at(body, pointer),
  );
  if (ordinal === response.ordinal && typeof value === "number")
    draft.numericReceipt = { first: value, distinct: false, mismatch: false };
  const receipt = draft.numericReceipt;
  if (receipt === undefined) return;
  if (typeof value !== "number" || String(value) !== id)
    receipt.mismatch = true;
  else if (value !== receipt.first) receipt.distinct = true;
};

const steady = (plan: StateWritePlan, draft: WriteDraft): boolean => {
  const receipt = draft.numericReceipt;
  if (receipt !== undefined && (!receipt.distinct || receipt.mismatch))
    return false;
  if (plan.address?.by !== "action") return true;
  const set = plan.rules.flatMap((rule) =>
    rule.rule === "set" ? [rule.field] : [],
  );
  return (
    (set.length > 0 || plan.rules.some((rule) => rule.rule === "toggle")) &&
    set.every((field) => draft.steady.has(field))
  );
};

const unstamped = (plan: StateWritePlan, draft: WriteDraft): boolean =>
  [...draft.unstamped].some(
    (field) => !plan.rules.some((rule) => rule.field === field),
  );

export const writeVerdict = (
  draft: WriteDraft,
  input: {
    readonly io: WriteIo;
    readonly entities: readonly StateEntity[];
    readonly views: ReadonlyMap<string, StateView>;
  },
): StateWritePlan => {
  const plan = draft.plan;
  if (plan.reason === null) {
    if (draft.calls === 0) plan.reason = "no-call";
    else if (draft.contradictedBy !== undefined) {
      plan.reason = "contradicted";
      plan.contradicted_by = draft.contradictedBy;
    } else if (draft.sideEffect) plan.reason = "side-effect";
    else if (
      draft.confirmed.length === 0 ||
      !steady(plan, draft) ||
      unstamped(plan, draft)
    )
      plan.reason = "unconfirmed";
    else if (!renders(plan, input)) plan.reason = "incomplete-entities";
  }
  plan.served = plan.reason === null;
  if (plan.served && plan.effect === "update" && plan.body !== null)
    requireStampMembers(plan.body, plan.rules);
  plan.checked_record_ordinals = [...new Set(draft.confirmed)];
  return { ...plan };
};
