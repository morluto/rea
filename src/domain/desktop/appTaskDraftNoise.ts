import { unescapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { isTimestamp } from "./appTask.js";
import {
  isAutomaticStyle,
  isIdentifyingAttribute,
  isNameLikeKey,
  isViewStateName,
  VIEW_STATE,
} from "./attributeRank.js";
import { isMemberCount } from "./appTaskDraftMemberCount.js";
import { idReferencesOf, mirrorsOf } from "./appTaskDraftMirrors.js";
import { isPositionalKey, memberPositionKeys } from "./positionalKeys.js";
import type { DesktopStateDifference } from "./stateChanges.js";
import { elementText, isXmlElement, resolvePointer } from "./viewPointer.js";
import { isRecord } from "../../kernel/isRecord.js";

export const NOISE_REASONS = [
  "view_state",
  "renumbered",
  "volatile",
  "timestamp",
  "upkeep",
  "layout",
] as const;
export type NoiseReason = (typeof NOISE_REASONS)[number];

const isViewStateValue = (value: string): boolean =>
  /^[\p{L}\d]+(?:[-_:.][\p{L}\d]+)*$/u.test(value) &&
  (/[-_:.]/u.test(value) || /\p{Ll}\p{Lu}/u.test(value)) &&
  VIEW_STATE.test(value);

const namesElement = (key: string) =>
  isNameLikeKey(key) || /^(?:[^:]*:)?key$/iu.test(key);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isUuid = (value: string): boolean => UUID.test(value);
const EPOCH_RANGE = [946_684_800, 4_102_444_800] as const;

const ENCODED =
  /^(?:iVBORw0KGgo[A-Za-z0-9+/=\r\n]*|(?=[^]*[a-z])(?=[^]*[A-Z])(?=[^]*\d)[A-Za-z0-9+/\r\n]{256,}={0,2})$/u;

export const isVolatileValue = (
  value: string,
  bookkeeping = false,
): boolean => {
  if (isUuid(value) || ENCODED.test(value.trim())) return true;
  if (!bookkeeping) return false;
  if (!/^\d{10}(?:\d{3})?$/u.test(value)) return false;
  const seconds = Number(value.slice(0, 10));
  if (!(seconds > EPOCH_RANGE[0] && seconds < EPOCH_RANGE[1])) return false;
  return true;
};

const TIME_OF_DAY =
  /^\d{2}:\d{2}:\d{2}(?:[.,]\d+(?:Z|[+-]\d{2}:?\d{2})?|Z|[+-]\d{2}:?\d{2})$/u;

export const isStamp = (value: JsonValue): boolean =>
  isTimestamp(value) ||
  (typeof value === "string" && TIME_OF_DAY.test(value.trim()));

const DATE_PART = /^(?:year|month|day|hour|minute|second)$/u;

const BOOKKEEPING =
  /^[cm]date$|creat(?:ed|ion)|modif(?:ied|ication)|updated|saved|changed|accessed|entered|timestamp/u;

export const isBookkeepingName = (name: string) =>
  BOOKKEEPING.test((name.split(":").at(-1) ?? name).toLowerCase());

export const isBookkeeping = (element: Element) =>
  isBookkeepingName(element.name);

const isDateInParts = (value: JsonValue | undefined): boolean => {
  if (!isXmlElement(value)) return false;
  const parts = new Set<string>();
  for (const child of value.children) {
    if (typeof child === "string" && /^[ \t\r\n]*$/u.test(child)) continue;
    const part = isXmlElement(child)
      ? (child.name.split(":").at(-1) ?? child.name).toLowerCase()
      : "";
    if (!DATE_PART.test(part) || !/^\s*\d+\s*$/u.test(elementText(child)))
      return false;
    parts.add(part);
  }
  return ["year", "month", "day"].every((part) => parts.has(part));
};

/** An ISO 8601 duration, as ODF's `meta:editing-duration` `PT2M2S`. */
const DURATION =
  /^P(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+W)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:[.,]\d+)?S)?)?$/u;
const META = /^(?:[^:]*:)?meta(?:data)?$/iu;
const COUNTER = /count|cycles?|revision/iu;

export const attributeKeyOf = (pointer: string): string | undefined => {
  const segments = pointer.split("/");
  return segments.at(-2) === "attributes"
    ? unescapeJsonPointerToken(segments.at(-1)!)
    : undefined;
};

const ownerOfAttribute = (pointer: string) =>
  pointer.split("/").slice(0, -2).join("/");

type Element = Record<string, JsonValue> & {
  name: string;
  children: JsonValue[];
};

type Along = (
  view: JsonValue | null,
  pointer: string,
  format: string,
) => Element[];

const elementsAlong: Along = (view, pointer, format) => {
  if (format !== "xml") return [];
  const segments = pointer.split("/");
  const elements: Element[] = [];
  for (let index = 2; index < segments.length; index += 1) {
    if (segments[index - 1] !== "children") continue;
    const element = resolvePointer(
      view,
      segments.slice(0, index + 1).join("/"),
      "xml",
    );
    if (isXmlElement(element)) elements.push(element);
  }
  return elements;
};

const scopedAlong = (): Along => {
  const byView = new Map<JsonValue | null, Map<string, Element[]>>();
  return (view, pointer, format) => {
    if (format !== "xml") return [];
    let byPointer = byView.get(view);
    if (byPointer === undefined) {
      byPointer = new Map();
      byView.set(view, byPointer);
    }
    const cached = byPointer.get(pointer);
    if (cached !== undefined) return cached;
    const elements = elementsAlong(view, pointer, format);
    byPointer.set(pointer, elements);
    return elements;
  };
};

const stampedAlong = (elements: readonly Element[]) => {
  let named = false;
  return elements.some((element) => {
    named ||= isBookkeeping(element);
    return named && isDateInParts(element);
  });
};

/** A date written whole, as GnuCash's `2026-11-06 08:50:12 +0000`, which `isTimestamp` reads only in ISO 8601's own spelling. */
const DATE_TEXT = /^\s*\d{4}-\d{2}-\d{2}\b/u;

const stampedWhole = (
  elements: readonly Element[],
  value: JsonValue | undefined,
) =>
  elements.some(isBookkeeping) &&
  DATE_TEXT.test(
    typeof value === "string"
      ? value
      : isXmlElement(value)
        ? elementText(value)
        : "",
  );

const assignedId = (element: Element) =>
  /^(?:[^:]*:)?id$/iu.test(element.name) &&
  isRecord(element.attributes) &&
  element.attributes.type === "guid";

const isGarbled = (value: string) =>
  [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f ||
      code === 0xfffd
    );
  });

const ID_COUNTER = /^(?:next|unique|last)[-_]?(?:[\p{L}_-]*)id$/iu;

const COUNTER_KEY = /^(?:next|unique|last)[-_]?[\p{L}_-]*$/iu;

const volatileAt = (
  elements: readonly Element[],
  key: string | undefined,
  value: JsonValue | undefined,
  fresh: boolean,
  xml: boolean,
) =>
  (typeof value === "string" &&
    ((xml &&
      isVolatileValue(
        value,
        elements.some(isBookkeeping) ||
          (key !== undefined && isBookkeepingName(key)),
      )) ||
      isGarbled(value) ||
      fresh)) ||
  (key !== undefined && ID_COUNTER.test(key.split(":").at(-1) ?? key)) ||
  metadataCount(elements, key, value) ||
  elements.some(assignedId) ||
  (xml && isXmlElement(value) && assignedId(value));

const freshIds = (
  change: Pick<DesktopStateDifference, "added">,
  ends: Ends,
): ReadonlySet<string> =>
  new Set(
    change.added.flatMap((pointer) => {
      const element = resolvePointer(
        ends.final,
        pointer,
        ends.format(ends.final, pointer),
      );
      return ends.format(ends.final, pointer) === "xml" && isXmlElement(element)
        ? Object.entries(element.attributes).flatMap(([key, value]) =>
            /^(?:[^:]*:)?(?:x|uu|g)?id$/iu.test(key) &&
            typeof value === "string" &&
            value.length >= 4 &&
            !/^\d+$/u.test(value)
              ? [value]
              : [],
          )
        : [];
    }),
  );

const isSlots = (element: Element) => /^(?:[^:]*:)?slots$/u.test(element.name);

export const inSplitDate = (view: JsonValue | null, pointer: string): boolean =>
  stampedAlong(elementsAlong(view, pointer, "xml"));

const holdsStamped = (value: JsonValue, named: boolean): boolean =>
  isXmlElement(value) &&
  value.children.some((child) => {
    if (!isXmlElement(child)) return false;
    const inside = named || isBookkeeping(child);
    return (inside && isDateInParts(child)) || holdsStamped(child, inside);
  });

export const holdsSplitDate = (
  view: JsonValue | null,
  pointer: string,
): boolean => {
  const along = elementsAlong(view, pointer, "xml");
  const value = resolvePointer(view, pointer, "xml");
  return (
    stampedAlong(along) ||
    (value !== undefined && holdsStamped(value, along.some(isBookkeeping)))
  );
};

const showsView = (element: Element) =>
  isViewStateName(element.name) ||
  Object.entries(isRecord(element.attributes) ? element.attributes : {}).some(
    ([key, value]) =>
      typeof value === "string" &&
      namesElement(key) &&
      (isViewStateValue(value) || VIEW_SETTING.test(value)),
  );

const VIEW_SETTING =
  /^\/(?:[\w-]+\/)+(?:visible|hidden|shown?|expanded|collapsed|geometry|state|size|zoom)$/iu;

interface Ends {
  readonly format: (view: JsonValue | null, pointer: string) => string;
  readonly baseline: JsonValue | null;
  readonly final: JsonValue | null;
}

const viewAt = (ends: Ends, pointer: string): JsonValue | null =>
  resolvePointer(ends.final, pointer, ends.format(ends.final, pointer)) ===
  undefined
    ? ends.baseline
    : ends.final;

const metadataCount = (
  elements: readonly Element[],
  key: string | undefined,
  value: JsonValue | undefined,
) => {
  if (
    typeof value !== "string" ||
    !elements.some(({ name }) => META.test(name))
  )
    return false;
  if (DURATION.test(value.trim())) return true;
  const own = key ?? elements.at(-1)?.name ?? "";
  return /^\d+$/u.test(value.trim()) && COUNTER.test(own);
};

const positionalRenumbering = (ends: Ends) => {
  const lists = new Map<string, ReadonlySet<string>>();
  return (pointer: string, key: string) => {
    const owner = ownerOfAttribute(pointer);
    const list = owner.split("/").slice(0, -1).join("/");
    const element =
      resolvePointer(ends.final, owner, ends.format(ends.final, owner)) ??
      resolvePointer(ends.baseline, owner, ends.format(ends.baseline, owner));
    if (
      ends.format(ends.final, owner) !== "xml" ||
      !list.endsWith("/children") ||
      !isXmlElement(element)
    )
      return false;
    let keys = lists.get(list);
    if (keys === undefined) {
      const newer = resolvePointer(
        ends.final,
        list,
        ends.format(ends.final, list),
      );
      const older = resolvePointer(
        ends.baseline,
        list,
        ends.format(ends.baseline, list),
      );
      keys =
        Array.isArray(newer) && Array.isArray(older)
          ? memberPositionKeys(newer, older).positional
          : new Set();
      lists.set(list, keys);
    }
    return isPositionalKey(keys, element.name, key);
  };
};

const ENTRY_META = /^\/entries\/[^/]+\/(?!view(?:\/|$))/u;

const ENTRY_VIEW = /^\/entries\/[^/]+\/view\//u;

const upkeepOf = (
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
  ends: Ends,
  noise: (pointer: string) => NoiseReason | undefined,
  along: Along,
) => {
  const added = new Set(change.added);
  const pointers = [...change.added, ...change.changed, ...change.removed];
  const gained = (pointer: string) => {
    if (
      ends.format(ends.final, pointer) !== "xml" ||
      !added.has(pointer) ||
      attributeKeyOf(pointer) !== "loext:tab-stop-distance" ||
      !pointer.startsWith("/entries/[name=styles.xml]/view/")
    )
      return false;
    const owner = ownerOfAttribute(pointer);
    return [ends.baseline, ends.final].every((view) =>
      isXmlElement(resolvePointer(view, owner, ends.format(view, owner))),
    );
  };
  const edited = new Set<string>();
  const filled = new Map<string, Map<string, number>>();
  for (const pointer of pointers) {
    const [entry] = ENTRY_VIEW.exec(pointer) ?? [];
    if (entry === undefined || noise(pointer) !== undefined) continue;
    const key = attributeKeyOf(pointer);
    if (!gained(pointer) || key === undefined) {
      edited.add(entry);
      continue;
    }
    const counts = filled.get(entry) ?? new Map<string, number>();
    filled.set(entry, counts);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const automatic = (pointer: string, key: string) =>
    [ends.baseline, ends.final].every((view) => {
      const value = resolvePointer(view, pointer, ends.format(view, pointer));
      return (
        value === undefined ||
        (typeof value === "string" && isAutomaticStyle(key, value))
      );
    });
  const styled = (pointer: string) => {
    const key = attributeKeyOf(pointer);
    const view = viewAt(ends, pointer);
    return (
      ends.format(view, pointer) === "xml" &&
      (ENTRY_VIEW.exec(pointer)?.[0] === "/entries/[name=styles.xml]/view/" ||
        (key !== undefined &&
          /style-name$/iu.test(key) &&
          automatic(pointer, key)) ||
        along(view, pointer, ends.format(view, pointer)).some(({ name }) =>
          STYLE_AREA.test(name),
        ))
    );
  };
  const elsewhere = pointers.some(
    (pointer) =>
      noise(pointer) === undefined &&
      !styled(pointer) &&
      !ENTRY_META.test(pointer),
  );
  return (pointer: string) => {
    const [entry] = ENTRY_VIEW.exec(pointer) ?? [];
    const key = attributeKeyOf(pointer);
    const count =
      entry === undefined || key === undefined
        ? 0
        : (filled.get(entry)?.get(key) ?? 0);
    const view = viewAt(ends, pointer);
    const inStyleArea = along(view, pointer, ends.format(view, pointer)).some(
      ({ name }) => STYLE_AREA.test(name),
    );
    const automaticName =
      key !== undefined && /style-name$/iu.test(key) && automatic(pointer, key);
    return (
      (elsewhere &&
        (automaticName || inStyleArea || (styled(pointer) && count >= 2))) ||
      (edited.size > 0 &&
        entry !== undefined &&
        !edited.has(entry) &&
        gained(pointer) &&
        count >= 2)
    );
  };
};

const STYLE_AREA =
  /^(?:office:(?:styles|automatic-styles|master-styles|font-face-decls)|style:(?:master-page|handout-master))$/u;

const COORDINATES =
  /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:[,;] ?-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)*$/u;

export const isCoordinates = (value: JsonValue | undefined): value is string =>
  typeof value === "string" && COORDINATES.test(value.trim());

const MAX_LAYOUT_CLIMB = 3;

const derivedLayout = (
  change: Pick<DesktopStateDifference, "changed">,
  ends: Ends,
) => {
  const textAt = (view: JsonValue | null, pointer: string) => {
    const element = resolvePointer(view, pointer, ends.format(view, pointer));
    return ends.format(view, pointer) === "xml" && isXmlElement(element)
      ? elementText(element)
      : undefined;
  };
  const known = new Map<string, boolean>();
  const retexted = (pointer: string) => {
    const before = textAt(ends.baseline, pointer);
    const found =
      known.get(pointer) ??
      (before !== undefined && before !== textAt(ends.final, pointer));
    known.set(pointer, found);
    return found;
  };
  const layout = new Set(
    change.changed.filter((pointer) => {
      const value = resolvePointer(
        ends.final,
        pointer,
        ends.format(ends.final, pointer),
      );
      const owner = ownerOfAttribute(pointer);
      if (
        attributeKeyOf(pointer) === undefined ||
        !isCoordinates(value) ||
        retexted(owner)
      )
        return false;
      const segments = owner.split("/");
      const above = Array.from({ length: MAX_LAYOUT_CLIMB }, (_, index) =>
        segments.slice(0, -2 * (index + 1)).join("/"),
      );
      const at = above.findIndex(
        (element) =>
          /\/children\/[^/]+$/u.test(element) &&
          element.split("/").at(-3) !== "root" &&
          retexted(element),
      );
      return (
        at >= 0 &&
        (/[,;]/u.test(value) ||
          namesLayout(ends.final, pointer, [owner, ...above.slice(0, at)]))
      );
    }),
  );
  return (pointer: string) => layout.has(pointer);
};

const DRAWING = /(?:diagram|widget|canvas|scene)s?$/iu;

const drawingLayout = (
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
  ends: Ends,
  noise: (pointer: string) => NoiseReason | undefined,
  along: Along,
) => {
  const drawn = (pointer: string) =>
    along(
      viewAt(ends, pointer),
      pointer,
      ends.format(viewAt(ends, pointer), pointer),
    ).some(({ name }) => DRAWING.test(name.split(":").at(-1) ?? name));
  const elsewhere = [...change.added, ...change.removed].some(
    (pointer) =>
      noise(pointer) === undefined &&
      !ENTRY_META.test(pointer) &&
      !drawn(pointer),
  );
  return (pointer: string) => {
    const value = resolvePointer(
      viewAt(ends, pointer),
      pointer,
      ends.format(viewAt(ends, pointer), pointer),
    );
    return (
      elsewhere &&
      attributeKeyOf(pointer) !== undefined &&
      isCoordinates(value) &&
      drawn(pointer) &&
      (/[,;]/u.test(value) ||
        namesLayout(viewAt(ends, pointer), pointer, [
          ownerOfAttribute(pointer),
        ]))
    );
  };
};

const LAYOUT_WORD =
  /^(?:pos|position|x|y|z|point|bb|bbox|bounds|rect|rectangle|corner|width|height|w|h|left|top|right|bottom|offset|origin|coords?)$/u;

const isLayoutName = (name: string) =>
  name
    .replaceAll(/(?<lower>\p{Ll})(?<upper>\p{Lu})/gu, "$<lower> $<upper>")
    .toLowerCase()
    .split(/[^\p{L}\d]+/u)
    .some((word) => LAYOUT_WORD.test(word));

const namesLayout = (
  view: JsonValue | null,
  pointer: string,
  elements: readonly string[],
) =>
  [
    attributeKeyOf(pointer) ?? "",
    ...elements.flatMap((at) => {
      const element = resolvePointer(view, at, "xml");
      return isXmlElement(element)
        ? [
            element.name,
            ...Object.entries(element.attributes).flatMap(([key, value]) =>
              isNameLikeKey(key) && typeof value === "string" ? [value] : [],
            ),
          ]
        : [];
    }),
  ].some(isLayoutName);

export const changeNoise = (
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
  input: Omit<Ends, "format">,
  format: Ends["format"],
): ((pointer: string) => NoiseReason | undefined) => {
  const ends: Ends = { ...input, format };
  const isXmlPointer = (pointer: string) => {
    const view = viewAt(ends, pointer);
    return ends.format(view, pointer) === "xml";
  };
  const xmlChange = {
    added: change.added.filter(
      (pointer) => ends.format(ends.final, pointer) === "xml",
    ),
    changed: change.changed.filter(isXmlPointer),
    removed: change.removed.filter(
      (pointer) => ends.format(ends.baseline, pointer) === "xml",
    ),
  };
  const byPosition = positionalRenumbering(ends);
  const fresh = freshIds(xmlChange, ends);
  const added = new Set(change.added);
  const freshAt = (
    pointer: string,
    key: string | undefined,
    value: JsonValue | undefined,
  ) =>
    typeof value === "string" &&
    fresh.has(value) &&
    ((key !== undefined && COUNTER_KEY.test(key.split(":").at(-1) ?? key)) ||
      pointer
        .split("/")
        .some((_, index, segments) =>
          added.has(segments.slice(0, index + 1).join("/")),
        ));
  const known = new Map<string, NoiseReason | undefined>();
  const along = scopedAlong();
  const base = (pointer: string): NoiseReason | undefined => {
    if (known.has(pointer)) return known.get(pointer);
    const view = viewAt(ends, pointer);
    const isXml = ends.format(view, pointer) === "xml";
    const key = isXml ? attributeKeyOf(pointer) : undefined;
    const elements = along(view, pointer, ends.format(view, pointer));
    const value = resolvePointer(view, pointer, ends.format(view, pointer));
    const reason: NoiseReason | undefined =
      elements.some(showsView) || (key !== undefined && isViewStateName(key))
        ? "view_state"
        : key !== undefined &&
            isIdentifyingAttribute(key) &&
            byPosition(pointer, key)
          ? "renumbered"
          : volatileAt(
                elements,
                key,
                value,
                isXml && freshAt(pointer, key, value),
                isXml,
              )
            ? "volatile"
            : isStamp(value ?? null) ||
                stampedAlong(elements) ||
                stampedWhole(elements, value)
              ? "timestamp"
              : elements.some(isSlots) ||
                  (isXml && isMemberCount(ends, pointer, key))
                ? "upkeep"
                : undefined;
    known.set(pointer, reason);
    return reason;
  };
  const upkeep = upkeepOf(change, ends, base, along);
  const layout = derivedLayout(change, ends);
  const drawing = drawingLayout(change, ends, base, along);
  const mirror = mirrorsOf(xmlChange, ends);
  const reference = idReferencesOf(xmlChange, ends);
  const classified = new Map<string, NoiseReason | undefined>();
  return (pointer) => {
    if (classified.has(pointer)) return classified.get(pointer);
    const reason =
      base(pointer) ??
      (isXmlPointer(pointer) &&
      (upkeep(pointer) || mirror(pointer) || reference(pointer))
        ? "upkeep"
        : isXmlPointer(pointer) && (layout(pointer) || drawing(pointer))
          ? "layout"
          : undefined);
    classified.set(pointer, reason);
    return reason;
  };
};
