import { asRecord } from "../kernel/isRecord.js";

export type JsonDuplicateMemberPolicy = "reject" | "last-wins";

export type ParsedJsonWithPolicy =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly firstObjectMember?: string;
    }
  | {
      readonly ok: false;
      readonly duplicate: JsonDuplicateMember;
      readonly cause?: undefined;
    }
  | {
      readonly ok: false;
      readonly cause: unknown;
      readonly duplicate?: undefined;
    };

export interface JsonDuplicateMember {
  readonly name: string;
  readonly offset: number;
}

export interface JsonDuplicateScanLimits {
  readonly maxDepth: number;
  readonly maxRetainedNames: number;
}

export interface JsonDuplicateScanResult {
  readonly member?: JsonDuplicateMember;
  readonly limitReached: boolean;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

export const parseJsonStringLiteral = (raw: string): unknown =>
  JSON.parse(raw) as unknown;

type JsonReviver = (
  key: string,
  value: unknown,
  context?: { readonly source?: string },
) => unknown;

export interface JsonObjectNumberSource {
  readonly name: string;
  readonly read: (
    owner: Record<string, unknown>,
    value: number,
    source: string,
  ) => void;
}

type JsonNumberObservation = JsonObjectNumberSource & {
  readonly root: unknown;
};

export function parseJsonWithDuplicatePolicy(
  text: string,
  policy: JsonDuplicateMemberPolicy,
  reviver?: JsonReviver,
): ParsedJsonWithPolicy;
export function parseJsonWithDuplicatePolicy(
  text: string,
  policy: "reject",
  observation: JsonObjectNumberSource,
): ParsedJsonWithPolicy;
export function parseJsonWithDuplicatePolicy(
  text: string,
  policy: JsonDuplicateMemberPolicy,
  read?: JsonReviver | JsonObjectNumberSource,
): ParsedJsonWithPolicy {
  const reviver = typeof read === "function" ? read : undefined;
  const observation = typeof read === "object" ? read : undefined;
  let value: unknown;
  try {
    value = JSON.parse(text, reviver) as unknown;
  } catch (cause: unknown) {
    return { ok: false, cause };
  }
  if (policy === "last-wins") return { ok: true, value };
  const members = observeJsonMembers(
    text,
    observation === undefined ? undefined : { ...observation, root: value },
  );
  if (members.duplicate !== undefined)
    return { ok: false, duplicate: members.duplicate };
  return members.firstObjectMember === undefined
    ? { ok: true, value }
    : { ok: true, value, firstObjectMember: members.firstObjectMember };
}

export const parseLastWinsJson = (
  text: string,
  reviver?: JsonReviver,
): unknown => JSON.parse(text, reviver) as unknown;

const decimalMemberPrefix = String.raw`:[\t\r\n ]*-?\d+[.Ee]`;
const mayHaveDecimalMember = new RegExp(decimalMemberPrefix, "u");
const decimalMemberValue =
  /[\t\r\n ]*:[\t\r\n ]*(-?\d+(?:\.\d+(?:[Ee][+-]?\d+)?|[Ee][+-]?\d+))/y;

class JsonNumberSourceCursor {
  readonly #objects: (Record<string, unknown> | undefined)[] = [];
  #next: Record<string, unknown> | undefined;

  constructor(private readonly observation: JsonNumberObservation) {
    this.#next = asRecord(observation.root);
  }

  enter(object: boolean): void {
    this.#objects.push(object ? this.#next : undefined);
    this.#next = undefined;
  }

  leave(): void {
    this.#objects.pop();
  }

  member(name: string, source: string, end: number): void {
    const owner = this.#objects.at(-1);
    if (owner === undefined) return;
    const value = owner[name];
    this.#next = asRecord(value);
    if (name !== this.observation.name || typeof value !== "number") return;
    decimalMemberValue.lastIndex = end;
    const raw = decimalMemberValue.exec(source)?.[1];
    if (raw !== undefined) this.observation.read(owner, value, raw);
  }
}

const observeJsonMembers = (
  text: string,
  observation?: JsonNumberObservation,
  limits?: JsonDuplicateScanLimits,
) => {
  const cursor =
    observation !== undefined && mayHaveDecimalMember.test(text)
      ? new JsonNumberSourceCursor(observation)
      : undefined;
  const open: (Set<string> | null)[] = [];
  let expectName = false;
  let firstObjectMember: string | undefined;
  let retainedNames = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) {
      const start = index;
      const shortEnd = start + 32;
      for (
        index++;
        index < shortEnd && text.charCodeAt(index) !== QUOTE;
        index++
      )
        if (text.charCodeAt(index) === BACKSLASH) index++;
      if (index >= shortEnd) {
        let quote = text.indexOf('"', index);
        while (quote >= 0) {
          let escapeStart = quote;
          while (
            escapeStart > index &&
            text.charCodeAt(escapeStart - 1) === BACKSLASH
          )
            escapeStart--;
          if ((quote - escapeStart) % 2 === 0) break;
          index = quote + 1;
          quote = text.indexOf('"', index);
        }
        index = quote < 0 ? text.length : quote;
      }
      if (!expectName) continue;
      expectName = false;
      const names = open.at(-1);
      if (names === null || names === undefined) continue;
      const raw = text.slice(start, index + 1);
      const name = raw.includes("\\")
        ? (JSON.parse(raw) as string)
        : raw.slice(1, -1);
      if (open.length === 1) firstObjectMember ??= name;
      if (names.has(name))
        return {
          firstObjectMember,
          duplicate: { name, offset: start },
          limitReached: false,
        };
      names.add(name);
      cursor?.member(name, text, index + 1);
      retainedNames++;
      if (limits !== undefined && retainedNames > limits.maxRetainedNames)
        return { firstObjectMember, duplicate: undefined, limitReached: true };
      continue;
    }
    switch (text[index]) {
      case "{":
        cursor?.enter(true);
        open.push(new Set());
        expectName = true;
        if (limits !== undefined && open.length > limits.maxDepth)
          return {
            firstObjectMember,
            duplicate: undefined,
            limitReached: true,
          };
        break;
      case "[":
        cursor?.enter(false);
        open.push(null);
        if (limits !== undefined && open.length > limits.maxDepth)
          return {
            firstObjectMember,
            duplicate: undefined,
            limitReached: true,
          };
        break;
      case "}":
      case "]": {
        cursor?.leave();
        const closed = open.pop();
        if (closed instanceof Set) retainedNames -= closed.size;
        expectName = false;
        break;
      }
      case ",":
        expectName = open.at(-1) instanceof Set;
        break;
      default:
        break;
    }
  }
  return { firstObjectMember, duplicate: undefined, limitReached: false };
};

export const findDuplicateJsonMember = (
  text: string,
): JsonDuplicateMember | undefined => observeJsonMembers(text).duplicate;

export const findDuplicateJsonMemberBounded = (
  text: string,
  limits: JsonDuplicateScanLimits,
): JsonDuplicateScanResult => {
  const members = observeJsonMembers(text, undefined, limits);
  return members.duplicate === undefined
    ? { limitReached: members.limitReached }
    : { member: members.duplicate, limitReached: members.limitReached };
};
