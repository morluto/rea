import { jsonPointerTokens } from "../jsonPointer.js";
import { identifierWords } from "../environment/environmentStateWords.js";
import type { JsonValue } from "../jsonValue.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import type { StateGateContext, StatePlan } from "./environmentStateGate.js";
import { startsAtBeginning } from "./environmentStatePaging.js";
import {
  envelopeMembers,
  mintedFor,
} from "./environmentStateResponseMembers.js";
import {
  ownMember,
  collectionPathOf,
  isObject,
  listItems,
  listsIds,
  pointerTo,
  recordedItemCount,
  same,
  scalarText,
  type JsonObject,
  type ListedIds,
} from "./environmentStateRules.js";

export const listFacts = (
  context: StateGateContext,
  plan: StatePlan,
  union: { add(object: JsonObject): void },
): {
  readonly whole: ReadonlySet<number>;
  readonly counters: string[];
  readonly minted: string[];
  readonly listedIds: ListedIds[];
} => {
  const field = context.idField(plan.type);
  const root = jsonPointerTokens(plan.pointer)[0];
  const whole = new Set<number>();
  const counting = new Map<number, string[]>();
  const listing = new Set<string>();
  const names = mintedFor(context.minted, plan.latest);
  const minted = new Set<string>();
  for (const record of plan.latest)
    context.withBody(record.ordinal, (body) => {
      const items =
        body === undefined ? undefined : listItems(body, plan.pointer);
      if (body === undefined || items === undefined) return;
      for (const name of envelopeMembers(body, names, plan.pointer))
        minted.add(name);
      items.forEach((item) => union.add(item));
      const parent = plan.pointer === "" || !isObject(body) ? {} : body;
      if (items.length >= 2)
        for (const [name, value] of Object.entries(parent))
          if (name !== root && listsIds(value, items, field)) listing.add(name);
      const matchingCounters: string[] = [];
      let partialTotal = false;
      for (const [counter, value] of itemTotals(parent, plan.pointer)) {
        if (recordedItemCount(value) === items.length)
          matchingCounters.push(counter);
        else if (value !== undefined) partialTotal = true;
      }
      counting.set(record.ordinal, matchingCounters);
      if (
        !startsAtBeginning(record.query) ||
        partialTotal ||
        hasContinuation(parent, root)
      )
        return;
      const ids = items.map((item) => scalarText(ownMember(item, field)) ?? "");
      const expected = context
        .inCollection(plan.type, collectionPathOf(record, false))
        .map((entity) => entity.id);
      if (same(ids, expected)) whole.add(record.ordinal);
    });
  const counters = [...new Set([...counting.values()].flat())].sort(compare);
  return {
    whole,
    counters,
    minted: [...minted].sort(compare),
    listedIds: [...listing].sort(compare).map((member) => ({ member, field })),
  };
};

export const itemTotals = (
  parent: JsonObject,
  listPointer: string,
): [counter: string, value: JsonValue | undefined][] => {
  const root = jsonPointerTokens(listPointer)[0];
  const totals: [string, JsonValue | undefined][] = [];
  for (const [name, value] of Object.entries(parent))
    if (isItemTotal(name))
      totals.push([name.startsWith("/") ? pointerTo(name) : name, value]);
    else if (isObject(value) && name !== root)
      for (const [inner, count] of Object.entries(value))
        if (isItemTotal(inner))
          totals.push([`${pointerTo(name)}${pointerTo(inner)}`, count]);
  return totals;
};

const LISTED_NOUNS = new Set(["elements", "entries", "items", "results"]);

export const isItemTotal = (name: string): boolean => {
  const tokens = identifierWords(name);
  return (
    (tokens.some(
      (token) =>
        token === "total" ||
        token === "count" ||
        token === "totalcount" ||
        token === "itemcount",
    ) ||
      (tokens.includes("number") &&
        tokens.some((token) => LISTED_NOUNS.has(token)))) &&
    !tokens.some(
      (token) => token === "page" || token === "pages" || token === "per",
    )
  );
};

const CONTINUATION_NAMES = new Set([
  "hasmore",
  "next",
  "nextcursor",
  "nextpage",
  "nextpagetoken",
  "nexttoken",
]);

const continues = (name: string, value: JsonValue | undefined): boolean => {
  const key = identifierWords(name).join("");
  if (key === "hasnextpage") return value === true;
  if (key === "islastpage") return value === false;
  return (
    CONTINUATION_NAMES.has(key) &&
    value !== undefined &&
    value !== null &&
    value !== false &&
    value !== ""
  );
};

const hasContinuation = (
  parent: JsonObject,
  root: string | undefined,
): boolean => {
  return Object.entries(parent).some(
    ([name, value]) =>
      continues(name, value) ||
      (name !== root &&
        isObject(value) &&
        Object.entries(value).some(([inner, flag]) => continues(inner, flag))),
  );
};
