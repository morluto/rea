import type { JsonValue } from "../domain/jsonValue.js";
import { jsonValueValidationIssue } from "../domain/jsonValue.js";

export const projectRadare2JsonOutput = (
  output: string,
): { readonly parsed: JsonValue } | undefined => {
  const trimmed = output.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return { parsed: JSON.parse(trimmed) as JsonValue };
  } catch {
    return undefined;
  }
};

const SUMMARY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  aflj: ["name", "addr", "size"],
  izzj: ["string", "vaddr", "paddr", "length"],
  iij: ["name", "ordinal", "bind", "type"],
  iEj: ["name", "vaddr", "bind", "type"],
  iSj: ["name", "size", "vaddr", "paddr", "perm"],
  iSSj: ["name", "size", "vaddr", "paddr", "perm"],
  irj: ["type", "vaddr", "paddr"],
  isj: ["name", "vaddr", "paddr", "size", "bind", "type"],
  axtj: ["from", "type", "opcode", "fcn_name"],
  axffj: ["type", "at", "ref", "name"],
  afij: ["name", "addr", "size", "nbbs", "ninstrs", "signature"],
  afvj: ["name", "type", "kind", "ref"],
};

const summaryEntries = (
  command: string,
  parsed: JsonValue,
): JsonValue[] | undefined => {
  if (Array.isArray(parsed)) return parsed;
  if (command !== "afvj" || typeof parsed !== "object" || parsed === null)
    return undefined;
  const groups = parsed as Record<string, unknown>;
  return ["reg", "sp", "bp"].flatMap((group) =>
    Array.isArray(groups[group]) ? (groups[group] as JsonValue[]) : [],
  );
};

export const projectRadare2Summary = (
  command: string,
  parsed: JsonValue,
): JsonValue[] | undefined => {
  const fields = Object.hasOwn(SUMMARY_FIELDS, command.trim())
    ? SUMMARY_FIELDS[command.trim()]
    : undefined;
  if (fields === undefined) return undefined;
  const entries = summaryEntries(command.trim(), parsed);
  if (entries === undefined) return undefined;
  return entries.map((entry): JsonValue => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      return entry;
    const source = entry as Record<string, unknown>;
    return Object.fromEntries(
      fields
        .filter((field) => source[field] !== undefined)
        .map((field) => [field, source[field] as JsonValue]),
    ) as { [key: string]: JsonValue };
  });
};

const jsonNumberLiteralsRoundTrip = (output: string): boolean => {
  let index = 0;
  while (index < output.length) {
    const character = output[index];
    if (character === '"') {
      index += 1;
      while (index < output.length) {
        if (output[index] === "\\") index += 2;
        else if (output[index] === '"') {
          index += 1;
          break;
        } else index += 1;
      }
      continue;
    }
    if (character !== "-" && (character! < "0" || character! > "9")) {
      index += 1;
      continue;
    }
    const start = index;
    index += 1;
    while (index < output.length && /[\d.eE+-]/u.test(output[index]!)) {
      index += 1;
    }
    const literal = output.slice(start, index);
    if (!numberLiteralIsFaithful(literal)) return false;
  }
  return true;
};

const numberLiteralIsFaithful = (literal: string): boolean => {
  try {
    const value = JSON.parse(literal) as unknown;
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    if (Number.isInteger(value) && Math.abs(value) > Number.MAX_SAFE_INTEGER)
      return false;
    if (/^-?[0-9]+$/u.test(literal)) return BigInt(literal) === BigInt(value);
    return true;
  } catch {
    return false;
  }
};

export const projectRadare2DeliveryViews = (
  command: string,
  output: string,
): {
  readonly parsed?: JsonValue;
  readonly summary?: ReadonlyArray<JsonValue>;
} => {
  const projection = projectRadare2JsonOutput(output);
  if (projection === undefined) return {};
  if (!jsonNumberLiteralsRoundTrip(output)) return {};
  if (jsonValueValidationIssue({ parsed: projection.parsed }) !== undefined)
    return {};
  const summary = projectRadare2Summary(command, projection.parsed);
  return {
    parsed: projection.parsed,
    ...(summary === undefined ? {} : { summary }),
  };
};
