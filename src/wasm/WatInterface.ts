import { analysisErrorRemediationAction } from "../domain/analysisErrorPresentation.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { WasmAdmissionError } from "./WasmAdmissionError.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import {
  DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
  WASM_ABSTRACT_REFERENCE_TYPES,
  wasmInterfaceEntryRepresentationBytes,
} from "../domain/wasm/wasmInterface.js";
import { WasmInterfaceBudget } from "../domain/wasm/wasmInterfaceBudget.js";
import type {
  WasmInterface,
  WasmInterfaceEntry,
  WasmInterfaceReferenceType,
  WasmInterfaceSignature,
  WasmInterfaceValueType,
} from "../domain/wasm/wasmInterface.js";
import { watString, watStringEnd } from "./WatString.js";
import { watCommentEnd } from "./WatComment.js";

const isWatWhitespace = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index);
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  return code >= 0x80 && /\s/u.test(text[index] ?? "");
};

const scanCommentEnd = (text: string, index: number): number | undefined => {
  const code = text.charCodeAt(index);
  if (code !== 0x3b && !(code === 0x28 && text.charCodeAt(index + 1) === 0x3b))
    return undefined;
  return watCommentEnd(text, index);
};

const skipWatTrivia = (form: string, start: number, end: number): number => {
  let i = start;
  while (i < end) {
    if (isWatWhitespace(form, i)) {
      i++;
      continue;
    }
    const commentEnd = scanCommentEnd(form, i);
    if (commentEnd === undefined) break;
    i = commentEnd;
  }
  return i;
};

const scanNestedFormEnd = (form: string, start: number): number => {
  let depth = 1;
  let i = start + 1;
  while (i < form.length && depth > 0) {
    const commentEnd = scanCommentEnd(form, i);
    if (commentEnd !== undefined) {
      i = commentEnd;
      continue;
    }
    const code = form.charCodeAt(i);
    if (code === 0x22) i = watStringEnd(form, i + 1);
    else {
      if (code === 0x28) depth++;
      else if (code === 0x29) depth--;
      i++;
    }
  }
  return i;
};

const startsQuotedIdentifier = (form: string, start: number): boolean =>
  form.charCodeAt(start) === 0x24 && form.charCodeAt(start + 1) === 0x22;

const startsAnnotation = (form: string, start: number): boolean =>
  form.charCodeAt(start) === 0x28 && form.charCodeAt(start + 1) === 0x40;

const scanAtomEnd = (form: string, start: number): number => {
  if (startsQuotedIdentifier(form, start)) return watStringEnd(form, start + 2);
  let i = start;
  while (i < form.length) {
    const code = form.charCodeAt(i);
    if (code === 0x28 || code === 0x29 || isWatWhitespace(form, i)) break;
    i++;
  }
  return i;
};

const splitParts = (form: string, maximumBytes?: number): readonly string[] => {
  const limit = maximumBytes ?? DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 0)
    new WasmInterfaceBudget(maximumBytes);
  let remaining = limit;
  const items: string[] = [];
  const last = form.length - 1;
  for (
    let i = skipWatTrivia(form, 1, last);
    i < last;
    i = skipWatTrivia(form, i, last)
  ) {
    const start = i;
    const code = form.charCodeAt(i);
    if (startsAnnotation(form, i)) {
      i = scanNestedFormEnd(form, i);
      continue;
    }
    if (code === 0x22) {
      i = watStringEnd(form, i + 1);
    } else if (code === 0x28) {
      i = scanNestedFormEnd(form, i);
    } else {
      i = scanAtomEnd(form, i);
      if (i > start && items[0] === "func" && items.length > 1 && code !== 0x24)
        break;
    }
    if (i <= start) throw new WasmAdmissionError("malformed_form");
    remaining -= 64 + (i - start) * 2;
    if (remaining < 0) new WasmInterfaceBudget(maximumBytes).reserve(limit + 1);
    items.push(form.slice(start, i));
  }
  return items;
};
const name = (text: string | undefined): string => {
  if (text?.startsWith('"') !== true)
    throw new WasmAdmissionError("name_missing");
  return decodeStrictUtf8(watString(text, 1).bytes, "preserve");
};
const integer = (text: string): string | null => {
  if (!/^(?:\d+|0x[\da-f]+)$/iu.test(text)) return null;
  return BigInt(text).toString();
};

const DEFINITION_KINDS = new Set(["func", "table", "memory", "global", "tag"]);

const toDefinitionKind = (rawKind: string): WasmInterfaceEntry["kind"] =>
  DEFINITION_KINDS.has(rawKind)
    ? (rawKind as WasmInterfaceEntry["kind"])
    : "unknown";

type SplitGroup = (group: string) => readonly string[];

const abstractReferences: ReadonlySet<string> = new Set(
  WASM_ABSTRACT_REFERENCE_TYPES,
);
const isAbstractReference = (
  type: string,
): type is WasmInterfaceReferenceType => abstractReferences.has(type);
const numericValues = new Set(["i32", "i64", "f32", "f64", "v128"]);
const isNumericValue = (
  type: string,
): type is Exclude<WasmInterfaceValueType, WasmInterfaceReferenceType> =>
  numericValues.has(type);

const nullableReferences = new Map<string, WasmInterfaceReferenceType>([
  ["func", "funcref"],
  ["extern", "externref"],
  ["any", "anyref"],
  ["eq", "eqref"],
  ["i31", "i31ref"],
  ["struct", "structref"],
  ["array", "arrayref"],
  ["exn", "exnref"],
  ["none", "nullref"],
  ["nofunc", "nullfuncref"],
  ["noextern", "nullexternref"],
  ["noexn", "nullexnref"],
]);

const referenceType = (
  type: string,
  splitGroup: SplitGroup,
): WasmInterfaceReferenceType | undefined => {
  if (type.charCodeAt(0) !== 0x28)
    return isAbstractReference(type) ? type : undefined;
  const parts = splitGroup(type);
  if (parts[0] !== "ref") return undefined;
  if (parts.length === 3 && parts[1] === "null")
    return nullableReferences.get(parts[2]!);
  const canonical = `(ref ${parts[1] ?? ""})`;
  return parts.length === 2 && isAbstractReference(canonical)
    ? canonical
    : undefined;
};

const valueType = (
  type: string,
  splitGroup: SplitGroup,
): WasmInterfaceValueType | undefined =>
  isNumericValue(type) ? type : referenceType(type, splitGroup);

const collectCategoryValues = (
  bodyParts: readonly string[],
  category: string,
  getGroupParts: (index: number) => readonly string[],
  splitGroup: SplitGroup,
): WasmInterfaceValueType[] | null => {
  const values: WasmInterfaceValueType[] = [];
  for (let i = 1; i < bodyParts.length; i++) {
    if (bodyParts[i]!.charCodeAt(0) !== 0x28) continue;
    const group = getGroupParts(i);
    if (group[0] !== category) continue;
    for (let j = 1; j < group.length; j++) {
      const type = group[j]!;
      if (type.charCodeAt(0) === 0x24) continue;
      const value = valueType(type, splitGroup);
      if (value === undefined) return null;
      values.push(value);
    }
  }
  return values;
};

const parseFunctionType = (
  bodyParts: readonly string[],
  kind: "func" | "tag",
  splitGroup: SplitGroup,
  initialChildren?: readonly (readonly string[] | undefined)[],
): WasmInterfaceSignature | null => {
  const children: (readonly string[] | undefined)[] = initialChildren
    ? [...initialChildren]
    : Array(bodyParts.length);
  const getGroupParts = (index: number): readonly string[] => {
    let group = children[index];
    if (group === undefined) {
      group = splitGroup(bodyParts[index]!);
      children[index] = group;
    }
    return group;
  };
  const params = collectCategoryValues(
    bodyParts,
    "param",
    getGroupParts,
    splitGroup,
  );
  const results = collectCategoryValues(
    bodyParts,
    "result",
    getGroupParts,
    splitGroup,
  );
  return params === null || results === null ? null : { kind, params, results };
};

const collectSignatureTokens = (
  kind: "memory" | "table",
  parts: readonly string[],
  splitGroup: SplitGroup,
): { readonly pageSize: string; readonly tokens: string[] } | null => {
  let pageSize = "65536";
  const tokens: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const token = parts[i]!;
    const first = token.charCodeAt(0);
    if (first === 0x28) {
      const reference =
        kind === "table" ? referenceType(token, splitGroup) : undefined;
      if (reference !== undefined) {
        tokens.push(reference);
        continue;
      }
      const declaration = splitGroup(token);
      if (
        kind !== "memory" ||
        declaration[0] !== "pagesize" ||
        declaration.length !== 2
      )
        return null;
      const parsedPageSize = integer(declaration[1] ?? "");
      if (parsedPageSize === null) return null;
      pageSize = parsedPageSize;
    } else if (first !== 0x24) {
      tokens.push(token);
    }
  }
  return { pageSize, tokens };
};

const parseMemoryOrTableSignature = (
  kind: "memory" | "table",
  parts: readonly string[],
  splitGroup: SplitGroup,
): WasmInterfaceSignature | null => {
  const collected = collectSignatureTokens(kind, parts, splitGroup);
  if (collected === null) return null;
  const { pageSize, tokens } = collected;
  let cursor = 0;
  const firstToken = tokens[cursor];
  const address_type = firstToken === "i64" ? "i64" : "i32";
  if (firstToken === "i64" || firstToken === "i32") cursor++;
  const minimum = integer(tokens[cursor++] ?? "");
  const possibleMaximum =
    cursor < tokens.length ? integer(tokens[cursor]!) : null;
  if (possibleMaximum !== null) cursor++;
  const shared = tokens[cursor] === "shared";
  if (shared) cursor++;
  if (minimum === null) return null;
  if (kind === "memory")
    return cursor === tokens.length
      ? {
          kind,
          page_size: pageSize,
          address_type,
          minimum,
          maximum: possibleMaximum,
          shared,
        }
      : null;
  const element = tokens[cursor++];
  return cursor === tokens.length &&
    element !== undefined &&
    isAbstractReference(element)
    ? {
        kind,
        address_type,
        minimum,
        maximum: possibleMaximum,
        shared,
        element,
      }
    : null;
};

const parseGlobalSignature = (
  parts: readonly string[],
  splitGroup: SplitGroup,
): WasmInterfaceSignature | null => {
  const declaration = parts[1]?.startsWith("$") === true ? parts[2] : parts[1];
  const group =
    declaration?.startsWith("(") === true ? splitGroup(declaration) : undefined;
  const mutable = group?.[0] === "mut";
  const declared = mutable ? group?.[1] : declaration;
  const value_type =
    declared === undefined ? undefined : valueType(declared, splitGroup);
  return value_type !== undefined
    ? { kind: "global", value_type, mutable }
    : null;
};

const parseFormSignature = (
  ctx: DecoderContext,
  parts: readonly string[],
): WasmInterfaceSignature | null => {
  const kind = parts[0];
  if (kind === "func" || kind === "tag") {
    const childGroups: (readonly string[] | undefined)[] = Array(parts.length);
    let typeUse: readonly string[] | undefined;
    for (let i = 1; i < parts.length; i++) {
      const token = parts[i]!;
      if (token.charCodeAt(0) !== 0x28) continue;
      const group = ctx.splitGroup(token);
      childGroups[i] = group;
      if (group[0] === "type") {
        typeUse = group;
        break;
      }
    }
    if (typeUse === undefined)
      return parseFunctionType(parts, kind, ctx.splitGroup, childGroups);
    const index = resolveIndex(ctx, "type", typeUse[1]);
    const type =
      index < 0 || ctx.typeSpaceUnknown ? undefined : ctx.types[index];
    return type?.kind === "func" ? { ...type, kind } : null;
  }
  if (kind === "memory" || kind === "table")
    return parseMemoryOrTableSignature(kind, parts, ctx.splitGroup);
  if (kind === "global") return parseGlobalSignature(parts, ctx.splitGroup);
  return null;
};

interface DecoderContext {
  readonly forms: readonly string[];
  readonly result: WasmInterface;
  readonly budget: WasmInterfaceBudget;
  readonly splitGroup: (form: string) => readonly string[];
  readonly getFormParts: (index: number) => readonly string[];
  readonly types: (WasmInterfaceSignature | null)[];
  readonly labelsBySpace: Map<string, Map<string, number | null>>;
  readonly definitions: Map<
    string,
    { signature: WasmInterfaceSignature | null }[]
  >;
  readonly ambiguousSpaces: Set<string>;
  typeSpaceUnknown: boolean;
}

const resolveIndex = (
  ctx: DecoderContext,
  space: string,
  reference: string | undefined,
): number =>
  reference === undefined
    ? -1
    : reference.startsWith("$")
      ? (ctx.labelsBySpace.get(space)?.get(reference) ?? -1)
      : Number(reference);

const indexLabel = (
  ctx: DecoderContext,
  label: string,
  space: string,
  index: number,
): void => {
  let labels = ctx.labelsBySpace.get(space);
  if (labels === undefined) {
    labels = new Map();
    ctx.labelsBySpace.set(space, labels);
  }
  if (!labels.has(label)) {
    labels.set(label, index);
    return;
  }
  if (!ctx.ambiguousSpaces.has(space)) {
    ctx.ambiguousSpaces.add(space);
    ctx.result.issues.push(
      `Ambiguous WAT identifiers in the ${space} index space; named references have unknown identity`,
    );
  }
  labels.set(label, null);
};

const addDefinition = (
  ctx: DecoderContext,
  p: readonly string[],
): {
  index: number;
  kind: WasmInterfaceEntry["kind"];
  signature: WasmInterfaceSignature | null;
} => {
  const kind = toDefinitionKind(p[0] ?? "unknown");
  let space = ctx.definitions.get(kind);
  if (space === undefined) {
    space = [];
    ctx.definitions.set(kind, space);
  }
  const item = {
    signature: parseFormSignature(ctx, p),
  };
  const label = p[1]?.startsWith("$") === true ? p[1] : undefined;
  ctx.budget.reserve(256);
  const index = space.length;
  space.push(item);
  if (label !== undefined) indexLabel(ctx, label, kind, index);
  return { index, kind, signature: item.signature };
};

const appendImportEntry = (ctx: DecoderContext, formIndex: number): void => {
  const p = ctx.getFormParts(formIndex);
  const body = p[3];
  if (body === undefined) throw new WasmAdmissionError("incomplete_import");
  const observed = addDefinition(ctx, ctx.splitGroup(body));
  const entry: WasmInterfaceEntry = {
    direction: "import",
    module: name(p[1]),
    name: name(p[2]),
    ...observed,
    wat_form: ctx.forms[formIndex]!,
    issue:
      observed.signature === null
        ? "Import type is outside admitted core signature semantics"
        : null,
  };
  ctx.budget.reserve(wasmInterfaceEntryRepresentationBytes(entry));
  ctx.result.entries.push(entry);
};

const appendExportEntry = (ctx: DecoderContext, formIndex: number): void => {
  const p = ctx.getFormParts(formIndex);
  const body = p[2];
  if (body === undefined) throw new WasmAdmissionError("incomplete_export");
  const descriptor = ctx.splitGroup(body);
  const kind = toDefinitionKind(descriptor[0] ?? "unknown");
  const space = ctx.definitions.get(kind);
  const index = resolveIndex(ctx, kind, descriptor[1]);
  const observed =
    space !== undefined && Number.isSafeInteger(index) && index >= 0
      ? space[index]
      : undefined;
  const entry: WasmInterfaceEntry = {
    direction: "export",
    module: null,
    name: name(p[1]),
    kind,
    index: observed === undefined ? null : index,
    signature: observed?.signature ?? null,
    wat_form: ctx.forms[formIndex]!,
    issue:
      observed?.signature == null
        ? "Export type/index is outside admitted core signature semantics"
        : null,
  };
  ctx.budget.reserve(wasmInterfaceEntryRepresentationBytes(entry));
  ctx.result.entries.push(entry);
};

const parseTypeBody = (
  ctx: DecoderContext,
  body: string,
): WasmInterfaceSignature | null => {
  let parts = ctx.splitGroup(body);
  if (parts[0] === "sub") {
    const inner = parts.at(-1);
    if (inner?.startsWith("(") !== true) return null;
    parts = ctx.splitGroup(inner);
  }
  return parts[0] === "func"
    ? parseFunctionType(parts, "func", ctx.splitGroup)
    : null;
};

const appendType = (ctx: DecoderContext, parts: readonly string[]): void => {
  if (parts[1]?.startsWith("$") === true)
    indexLabel(ctx, parts[1], "type", ctx.types.length);
  const body = parts.find((item) => item.startsWith("("));
  ctx.budget.reserve(256 + (body?.length ?? 0) * 6);
  ctx.types.push(body === undefined ? null : parseTypeBody(ctx, body));
};

const appendRecursionGroup = (
  ctx: DecoderContext,
  parts: readonly string[],
): void => {
  for (const member of parts.slice(1)) {
    const memberParts = member.startsWith("(") ? ctx.splitGroup(member) : [];
    if (memberParts[0] === "type") appendType(ctx, memberParts);
    else ctx.typeSpaceUnknown = true;
  }
};

const readFormHead = (form: string): string | undefined => {
  const last = form.length - 1;
  const i = skipWatTrivia(form, 1, last);
  if (i >= last) return undefined;
  const code = form.charCodeAt(i);
  if (code === 0x22 || code === 0x28) return undefined;
  const end = scanAtomEnd(form, i);
  return end > i ? form.slice(i, end) : undefined;
};

const decodeWatInterface = (
  forms: readonly string[],
  result: WasmInterface,
  maximumBytes: number | undefined,
): WasmInterface => {
  const shortGroupCache = new Map<string, readonly string[]>();
  const splitGroup = (form: string): readonly string[] => {
    if (form.length > 256) return splitParts(form, maximumBytes);
    let cached = shortGroupCache.get(form);
    if (cached === undefined) {
      cached = splitParts(form, maximumBytes);
      if (shortGroupCache.size < 4096) shortGroupCache.set(form, cached);
    }
    return cached;
  };
  const getFormParts = (index: number): readonly string[] =>
    splitParts(forms[index]!, maximumBytes);
  const typeIndices: number[] = [];
  const importIndices: number[] = [];
  const definitionIndices: number[] = [];
  const exportIndices: number[] = [];
  for (let i = 0; i < forms.length; i++) {
    const head = readFormHead(forms[i]!);
    if (head === "type" || head === "rec") typeIndices.push(i);
    else if (head === "import") importIndices.push(i);
    else if (head === "export") exportIndices.push(i);
    else if (head !== undefined && DEFINITION_KINDS.has(head))
      definitionIndices.push(i);
  }
  const ctx: DecoderContext = {
    forms,
    result,
    budget: new WasmInterfaceBudget(maximumBytes),
    splitGroup,
    getFormParts,
    types: [],
    labelsBySpace: new Map(),
    definitions: new Map(),
    ambiguousSpaces: new Set(),
    typeSpaceUnknown: false,
  };
  for (const i of typeIndices) {
    const parts = getFormParts(i);
    if (parts[0] === "rec") appendRecursionGroup(ctx, parts);
    else appendType(ctx, parts);
  }
  for (const i of importIndices) appendImportEntry(ctx, i);
  for (const i of definitionIndices) addDefinition(ctx, getFormParts(i));
  for (const i of exportIndices) appendExportEntry(ctx, i);
  return result;
};

export const parseWatInterface = (
  forms: readonly string[],
  maximumBytes?: number,
): WasmInterface => {
  const result: WasmInterface = { state: "complete", entries: [], issues: [] };
  try {
    return decodeWatInterface(forms, result, maximumBytes);
  } catch (cause: unknown) {
    if (!(cause instanceof AnalysisResourceConstraintError)) throw cause;
    result.state = "partial";
    result.issues.push(cause.message);
    const remediation = analysisErrorRemediationAction(cause);
    if (remediation !== undefined) result.issues.push(remediation);
    return result;
  }
};
