import { decodeLimit } from "../../domain/parseFailure.js";
import { isRecord } from "../../kernel/isRecord.js";
import {
  isOtlpAttribute,
  readOtlpSpanIds,
  selectedOtlpAnyValue,
  otlpAttributeSelection,
} from "../../domain/otlpTrace/parseOtlpTrace.js";

/** Bound retained source-coordinate metadata independently of input byte size. */
export const OTLP_MAX_LOSSY_FIELDS = 16_384;
type JsonObject = Record<string, unknown>;
type Plan =
  | {
      readonly kind: "object";
      readonly fields: Readonly<Record<string, Plan>>;
      readonly anyValue?: true;
    }
  | {
      readonly kind: "array";
      readonly item: Plan;
      readonly attributes?: "span" | "resource";
      readonly spans?: true;
    }
  | {
      readonly kind: "number";
      // A field kept as raw evidence holds whatever JSON.parse produced, so a
      // rounded literal only matters when the value reads as an integer.
      readonly retained?: true;
      // A ProtoJSON 64-bit field accepts exponent and fractional spellings, so
      // its exact decimal string never matches the parsed number and must not
      // be judged by that comparison.
      readonly unsigned?: true;
    };

const numeric: Plan = { kind: "number" };
const retainedNumeric: Plan = { kind: "number", retained: true };
const unsignedNumeric: Plan = { kind: "number", unsigned: true };
const value: Plan = {
  kind: "object",
  anyValue: true,
  fields: {
    intValue: unsignedNumeric,
    stringValue: retainedNumeric,
    boolValue: retainedNumeric,
    bytesValue: retainedNumeric,
  },
};
const attribute: Plan = { kind: "object", fields: { value } };
const attributes = (kind: "span" | "resource"): Plan => ({
  kind: "array",
  item: attribute,
  attributes: kind,
});
const span: Plan = {
  kind: "object",
  fields: {
    parentSpanId: numeric,
    startTimeUnixNano: unsignedNumeric,
    endTimeUnixNano: unsignedNumeric,
    droppedEventsCount: unsignedNumeric,
    droppedLinksCount: unsignedNumeric,
    droppedAttributesCount: unsignedNumeric,
    attributes: attributes("span"),
  },
};
const scope: Plan = {
  kind: "object",
  fields: { spans: { kind: "array", item: span, spans: true } },
};
const resource: Plan = {
  kind: "object",
  fields: {
    attributes: attributes("resource"),
    droppedAttributesCount: unsignedNumeric,
  },
};
const group: Plan = {
  kind: "object",
  fields: { resource, scopeSpans: { kind: "array", item: scope } },
};
const root: Plan = {
  kind: "object",
  fields: { resourceSpans: { kind: "array", item: group } },
};

const record = (value: unknown): value is JsonObject => isRecord(value);

/** Scan source coordinates only for numeric values that the OTLP inventory may read.
 * The native parser has already validated the JSON. Unselected values are skipped
 * without constructing tokens or recursively walking their object representation. */
export const scanOtlpNumbers = (
  text: string,
  document: unknown,
  exact: (value: number, source: string) => boolean,
  limits: { readonly max_spans: number; readonly max_attributes: number },
): ((holder: object, key: string) => boolean) => {
  const lossy = new WeakMap<object, Set<string>>();
  let marked = 0;
  let selectedSpans = 0;
  let position = 0;
  const whitespace = () => {
    while (" \t\r\n".includes(text[position] ?? "\0")) position++;
  };
  const stringEnd = () => {
    position++;
    while (position < text.length) {
      const c = text[position++];
      if (c === "\\") position++;
      else if (c === '"') return;
    }
  };
  const skip = () => {
    whitespace();
    const first = text[position];
    if (first === '"') {
      stringEnd();
      return;
    }
    if (first === "{" || first === "[") {
      let depth = 0;
      do {
        const c = text[position];
        if (c === '"') stringEnd();
        else {
          position++;
          if (c === "{" || c === "[") depth++;
          else if (c === "}" || c === "]") depth--;
        }
      } while (depth > 0 && position < text.length);
      return;
    }
    while (position < text.length && !",}] \t\r\n".includes(text[position]!))
      position++;
  };
  const visit = (plan: Plan, node: unknown): void => {
    whitespace();
    if (plan.kind === "object" && text[position] === "{" && record(node)) {
      position++;
      whitespace();
      // JSON.parse keeps the last occurrence of each object key. Find those
      // source coordinates before interpreting children, so overwritten arrays
      // never acquire metadata for the surviving parsed values.
      const members = new Map<
        string,
        { readonly child: Plan; readonly from: number; readonly end: number }
      >();
      while (text[position] !== "}") {
        const start = position;
        stringEnd();
        const key: string = JSON.parse(text.slice(start, position));
        whitespace();
        position++;
        whitespace();
        const child = Object.hasOwn(plan.fields, key)
          ? plan.fields[key]
          : undefined;
        const from = position;
        skip();
        if (child !== undefined)
          members.set(key, { child, from, end: position });
        whitespace();
        if (text[position] === ",") {
          position++;
          whitespace();
        } else break;
      }
      const objectEnd = position + 1;
      const selected =
        plan.anyValue === true ? selectedOtlpAnyValue(node) : undefined;
      for (const [key, { child, from, end }] of members) {
        if (plan.anyValue === true && key !== selected) continue;
        position = from;
        if (child.kind === "number") {
          const current = node[key];
          const sized = child.retained === true || child.unsigned !== undefined;
          // A quoted ProtoJSON integer — "1e3", "1.5e3" — reaches the reader as
          // the exact digits it spells, so a value already held as a string is
          // not the rounded number this scan rejects.
          const numericSource =
            typeof current !== "string" &&
            (text[from] === "-" ||
              (text[from] !== undefined &&
                text[from]! >= "0" &&
                text[from]! <= "9"));
          // A retained or sized field is only at risk when the parsed number is
          // one the reader consumes; rounding a literal it never turns into a
          // number is evidence the source file still holds.
          const integral =
            !sized ||
            (typeof current === "number" && Number.isInteger(current));
          if (
            typeof current === "number" &&
            numericSource &&
            integral &&
            (end - from > 256 || !exact(current, text.slice(from, end)))
          ) {
            if (marked >= OTLP_MAX_LOSSY_FIELDS)
              throw decodeLimit(
                "otlp-trace",
                "Too many imprecise numeric fields to retain source coordinates.",
                {
                  name: "max_lossy_fields",
                  maximum: OTLP_MAX_LOSSY_FIELDS,
                },
              );
            marked++;
            const fields = lossy.get(node) ?? new Set<string>();
            fields.add(key);
            lossy.set(node, fields);
          }
        } else visit(child, node[key]);
      }
      position = objectEnd;
    } else if (
      plan.kind === "array" &&
      text[position] === "[" &&
      Array.isArray(node)
    ) {
      position++;
      whitespace();
      let index = 0;
      const attributeSelection =
        plan.attributes === undefined
          ? undefined
          : otlpAttributeSelection(
              node,
              limits.max_attributes,
              plan.attributes === "resource",
            );
      while (text[position] !== "]") {
        const item = node[index];
        let selected = true;
        if (plan.spans === true) {
          selected =
            selectedSpans < limits.max_spans &&
            record(item) &&
            readOtlpSpanIds(item) !== undefined;
          if (selected) selectedSpans++;
        } else if (attributeSelection !== undefined) {
          selected =
            index < attributeSelection.end &&
            index !== attributeSelection.serviceIndex &&
            isOtlpAttribute(item);
        }
        if (selected) visit(plan.item, item);
        else skip();
        index++;
        whitespace();
        if (text[position] === ",") {
          position++;
          whitespace();
        } else break;
      }
      position++;
    } else skip();
  };
  visit(root, document);
  return (holder, key) => lossy.get(holder)?.has(key) === true;
};
