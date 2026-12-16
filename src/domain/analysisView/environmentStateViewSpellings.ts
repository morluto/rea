import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  isObject,
  same,
  type JsonObject,
} from "./environmentStateRules.js";
import {
  readClock,
  type ClockFormat,
} from "../environment/environmentStateWriteValues.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";

type Retain = (bytes: number) => void;

const sameKeys = (left: readonly string[], shown: JsonObject): boolean =>
  left.length === Object.keys(shown).length &&
  left.every((key) => Object.hasOwn(shown, key));

export class ClockSpellings {
  readonly #fields = new Map<
    string,
    {
      matched: ClockFormat | null | undefined;
      other: ClockFormat | null | undefined;
    }
  >();

  readonly #shapes = new Map<
    string,
    { keys: string[] | null; projects: boolean }
  >();

  constructor(private readonly retain: Retain) {
    retain(ENTRY_BYTES);
  }

  #shape(
    field: string,
    shown: JsonObject,
    stored: JsonValue | undefined,
  ): void {
    const keys = Object.keys(shown);
    const projects =
      isObject(stored) &&
      Object.keys(stored).some((key) => !Object.hasOwn(shown, key));
    const facts = this.#shapes.get(field);
    if (facts === undefined) {
      this.retain(
        ENTRY_BYTES * 2 +
          textBytes(field.length) +
          keys.reduce(
            (sum, key) => sum + ENTRY_BYTES + textBytes(key.length),
            0,
          ),
      );
      this.#shapes.set(field, { keys, projects });
      return;
    }
    if (facts.keys !== null && !sameKeys(facts.keys, shown)) facts.keys = null;
    facts.projects ||= projects;
  }

  #note(
    field: string,
    category: "matched" | "other",
    format: ClockFormat | null,
  ): void {
    let facts = this.#fields.get(field);
    if (facts === undefined) {
      this.retain(ENTRY_BYTES + textBytes(field.length));
      facts = { matched: undefined, other: undefined };
      this.#fields.set(field, facts);
    }
    const held = facts[category];
    if (held === undefined) {
      if (format !== null)
        this.retain(
          ENTRY_BYTES +
            (format.kind === "iso" ? textBytes(format.zone.length) : 0),
        );
      facts[category] = format;
    } else if (held !== null && !same(held, format)) facts[category] = null;
  }

  note(stored: JsonObject, shown: JsonObject): void {
    for (const [field, value] of Object.entries(shown)) {
      if (isObject(value)) this.#shape(field, value, ownMember(stored, field));
      const now = readClock(value);
      if (now === undefined) continue;
      const was = Object.hasOwn(stored, field)
        ? readClock(stored[field])
        : undefined;
      if (
        was === undefined ||
        was.ms !== now.ms ||
        was.subMillisecond !== now.subMillisecond
      ) {
        this.#note(field, "other", now.format);
        continue;
      }
      const spelled = same(stored[field], value) ? null : now.format;
      this.#note(field, "matched", spelled);
    }
  }

  get #nested(): { readonly nested_fields?: Record<string, string[]> } {
    const nested = [...this.#shapes].flatMap(([field, { keys, projects }]) =>
      keys !== null && projects ? [[field, keys] as const] : [],
    );
    return nested.length === 0
      ? {}
      : { nested_fields: Object.fromEntries(nested) };
  }

  get view(): {
    readonly clock_formats?: Record<string, ClockFormat>;
    readonly nested_fields?: Record<string, string[]>;
  } {
    const formats: [string, ClockFormat][] = [];
    for (const [field, { matched, other }] of this.#fields) {
      if (
        matched === undefined ||
        matched === null ||
        other === null ||
        (other !== undefined && !same(other, matched))
      )
        continue;
      if (formats.length === 0) this.retain(ENTRY_BYTES * 2);
      this.retain(ENTRY_BYTES * 2 + textBytes(field.length));
      formats.push([field, matched]);
    }
    return {
      ...(formats.length === 0
        ? {}
        : { clock_formats: Object.fromEntries(formats) }),
      ...this.#nested,
    };
  }
}
