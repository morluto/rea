import { BinaryReader } from "../../domain/binaryContainer.js";
import { CoverageAccumulator } from "../../domain/coverageAccumulator.js";
import { jsonStringByteLength } from "../../domain/jsonStringByteLength.js";
import {
  managedDecodeBudget,
  ManagedRepresentationFailure,
} from "../../domain/managed/managedDecodeBudget.js";
import {
  MANAGED_FEATURE_INVENTORY_FORMAT,
  type InventoryManagedFeaturesInput,
  type ManagedEnumArgument,
  type ManagedFeatureEnum,
  type ManagedFeatureInventory,
} from "../../domain/managed/managedFeatureInventory.js";
import { DEFAULT_MANAGED_REPRESENTATION_BYTES } from "../../domain/managed/managedInspectionLimits.js";
import {
  methodValueTypeParameters,
  parseTypes,
  readTypeDefinitions,
  type ParsedInstruction,
} from "../../domain/managed/managedMemberInspectorCore.js";
import { memberDeclaringTypeRowLookup } from "../../domain/managed/managedMemberOwnership.js";
import { readMemberReferenceRowFacts } from "../../domain/managed/managedMemberReferenceRows.js";
import {
  decodeMetadataCodedIndex,
  type MetadataTokenFact,
  metadataRowCursor,
  metadataToken,
  readMetadataBlob,
  readMetadataString,
  readMetadataUserString,
} from "../../domain/managed/managedMetadataHeaps.js";
import {
  MANAGED_CODED_INDEXES,
  readManagedMetadataLayout,
} from "../../domain/managed/managedMetadataLayout.js";
import { readManagedPeLayout } from "../../domain/managed/managedPeReader.js";
import {
  appendManagedParseIssues,
  ManagedReaderFailure,
  managedIssueTargetFailure,
} from "../../domain/managed/managedReaderFailure.js";
import { managedSignatureTypeNames } from "../../domain/managed/managedSignatureTypeNames.js";
import { managedTypeReferences } from "../../domain/managed/managedTypeReferences.js";
import { readTypeMemberListFacts } from "../../domain/managed/managedTypeMemberLists.js";
import type { ManagedParseIssue } from "../../domain/managed/managedArtifact.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  unsupportedInput,
} from "../../domain/parseFailure.js";
import { methodInstructions } from "../ManagedMethodBodyReader.js";
import {
  readMethodDefinitionName,
  readMethodDefinitionRow,
} from "../ManagedMethodDefinitionRows.js";
import { createManagedConstantReader } from "../ManagedConstants.js";
import { parseFields } from "../ManagedMemberRows.js";
import { typeNameLookup } from "../ManagedTypeNames.js";

/** ECMA-335 tables this reader resolves. */
const TYPE_REF_TABLE = 0x01;
const TYPE_DEF_TABLE = 0x02;
const METHOD_DEF_TABLE = 0x06;
const MEMBER_REF_TABLE = 0x0a;
const METHOD_SPEC_TABLE = 0x2b;
const USER_STRING_TABLE = 0x70;
/** FieldAttributes.Static: an enum's members; `value__` is the instance field. */
const STATIC_FIELD = 0x0010;
/** Names that announce an enum of kinds. */
const KIND_NAME = /(?:Type|Kind|Mode|Category)$/u;
const GUID_TEXT =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const GUID = new RegExp(`^(?:\\{(${GUID_TEXT})\\}|(${GUID_TEXT}))$`, "iu");
/** Bits an unsigned underlying type keeps of a pushed constant. */
const UNSIGNED_BITS = new Map([
  ["u1", 8],
  ["u2", 16],
  ["u4", 32],
  ["u8", 64],
]);
/** Accounted bytes of one retained row beside its text. */
const ROW_BYTES = 128;
/** Accounted bytes of one cached non-value-type parameter slot in `callees`. */
const PARAMETER_SLOT_BYTES = 16;
/** Accounted bytes of one cached value-type parameter entry beside its name. */
const PARAMETER_OBJECT_BYTES = 64;
const CALLS = new Set(["call", "callvirt", "newobj"]);
/** Instructions that push one value and pop none. */
const SINGLE_PUSH =
  /^(?:ld(?:arg|arga|loc|loca)(?:\.[0-3s])?|ldnull|ldstr|ldsfld|ldsflda|ldtoken|ldftn|ldc\..+)$/u;

type CalleeParameter = {
  readonly name: string;
  /** TypeDef row when the type is defined here, else null. */
  readonly definition: number | null;
} | null;

interface Callee {
  readonly name: string;
  readonly parameters: readonly CalleeParameter[];
}

/** The constant an `ldc` pushes, as decimal text; null for other instructions. */
const constantOf = ({ opcode, operand }: ParsedInstruction): string | null => {
  const implicit = /^ldc\.i4\.(m1|[0-8])$/u.exec(opcode);
  if (implicit !== null) return implicit[1] === "m1" ? "-1" : implicit[1]!;
  if (
    (opcode === "ldc.i4.s" || opcode === "ldc.i4" || opcode === "ldc.i8") &&
    operand !== null
  )
    return operand;
  return null;
};

/** Absolute targets of every branch and switch, so joins stop argument matching. */
const branchTargets = (
  instructions: readonly ParsedInstruction[],
  il: Buffer,
): ReadonlySet<number> => {
  const targets = new Set<number>();
  const reader = new BinaryReader(il, true, "cil");
  for (const instruction of instructions) {
    if (instruction.operandKind === "branch" && instruction.operand !== null)
      targets.add(Number(instruction.operand));
    else if (instruction.operandKind === "switch") {
      // switch N, then N 32-bit targets relative to the next instruction.
      const count = reader.u32(instruction.offset + 1);
      const next = instruction.offset + 5 + count * 4;
      for (let index = 0; index < count; index += 1)
        targets.add(next + reader.i32(instruction.offset + 5 + index * 4));
    }
  }
  return targets;
};

/** A constant pushed for one of a call's parameters. */
interface PushedConstant {
  readonly parameter: number;
  readonly value: string;
  readonly offset: number;
}

/** The fields `recordArguments` derives for each site. */
type EnumArgumentFacts = Pick<
  ManagedEnumArgument,
  "enum" | "defined_here" | "value" | "member" | "callee" | "parameter"
>;

/**
 * The constants pushed for a call's parameters, in IL order. Walking back from
 * the call, each instruction that pushes one value and pops none supplies the
 * next parameter from the end; a branch target, where the stack is a join, or
 * any other instruction stops the walk.
 */
const pushedConstants = (
  instructions: readonly ParsedInstruction[],
  call: number,
  targets: ReadonlySet<number>,
  parameterCount: number,
): PushedConstant[] => {
  const pushed: PushedConstant[] = [];
  let previous = call - 1;
  for (
    let parameter = parameterCount - 1;
    parameter >= 0 && previous >= 0;
    parameter -= 1, previous -= 1
  ) {
    if (targets.has(instructions[previous + 1]!.offset)) break;
    const pusher = instructions[previous]!;
    if (!SINGLE_PUSH.test(pusher.opcode)) break;
    const value = constantOf(pusher);
    if (value !== null)
      pushed.push({ parameter, value, offset: pusher.offset });
  }
  return pushed.reverse();
};

const recover = (
  bytes: Buffer,
  artifact: ManagedFeatureInventory["artifact"],
  input: Pick<
    InventoryManagedFeaturesInput,
    "max_entries" | "max_text_bytes" | "max_metadata_representation_bytes"
  >,
): ManagedFeatureInventory => {
  const pe = readManagedPeLayout(bytes);
  if (pe.cli === null)
    throw unsupportedInput(
      MANAGED_FEATURE_INVENTORY_FORMAT,
      "The file is not a managed assembly with a CLI header",
      { field: "cli-header" },
    );
  const layout = readManagedMetadataLayout(
    bytes,
    pe.rvaToOffset(pe.cli.metadata.rva, pe.cli.metadata.size, "cli.metadata"),
    pe.cli.metadata.size,
    input.max_metadata_representation_bytes,
  );
  const budget = managedDecodeBudget(layout);
  const issues: ManagedParseIssue[] = [];
  const memberLists = readTypeMemberListFacts(bytes, layout);
  const ranges = readTypeDefinitions(bytes, layout, issues, memberLists);
  const parsedTypes = parseTypes(bytes, layout, ranges);
  const references = managedTypeReferences(bytes, layout, issues);
  appendManagedParseIssues(issues, parsedTypes.issues);
  const { operand: signatureTypeName, displayName: displayTypeName } =
    managedSignatureTypeNames(layout, issues, parsedTypes, references);
  /** One spelling, nesting included, for definitions and signature operands. */
  const nameOf = (table: number, row: number): string | null =>
    table === TYPE_DEF_TABLE || table === TYPE_REF_TABLE
      ? displayTypeName({
          value: (row << 2) | (table === TYPE_REF_TABLE ? 1 : 0),
          coordinate: { table, row },
        })
      : typeName({ table, row, token: metadataToken(table, row) });
  const { name: typeName } = typeNameLookup(
    bytes,
    layout,
    ranges,
    issues,
    references,
    signatureTypeName,
  );

  let entries = 0;
  let textBytes = 0;
  /** Charge one retained row, or a type's header when `rows` is 0, before it is kept. */
  const report = (rows: number, ...texts: readonly string[]): void => {
    entries += rows;
    if (entries > input.max_entries)
      throw decodeLimit(
        MANAGED_FEATURE_INVENTORY_FORMAT,
        `The inventory has more than max_entries=${String(input.max_entries)} rows`,
        { name: "max_entries", maximum: input.max_entries },
      );
    let rowText = 0;
    for (const text of texts) rowText += jsonStringByteLength(text);
    textBytes += rowText;
    if (textBytes > input.max_text_bytes)
      throw decodeLimit(
        MANAGED_FEATURE_INVENTORY_FORMAT,
        `The inventory's names and literals exceed max_text_bytes=${String(input.max_text_bytes)}`,
        { name: "max_text_bytes", maximum: input.max_text_bytes },
      );
    budget.reserve(ROW_BYTES + rowText, null);
  };

  // Enums: TypeDefs that extend System.Enum, with their constant members.
  const typeNames = new Map<number, string>();
  const enumRows = new Map<number, ManagedFeatureEnum>();
  const enumTokens = new Set<string>();
  for (const { row, type } of parsedTypes.types) {
    typeNames.set(row, nameOf(TYPE_DEF_TABLE, row) ?? type.full_name);
    const base = type.extends_token;
    if (
      base === null ||
      Number.parseInt(base.slice(2, 4), 16) !== TYPE_REF_TABLE
    )
      continue;
    const reference = references(Number.parseInt(base.slice(4), 16));
    if (reference?.namespace !== "System" || reference.name !== "Enum")
      continue;
    enumTokens.add(type.token);
  }
  const fields = parseFields(bytes, layout, ranges, memberLists, {
    signatureTypeName,
    displayTypeName,
    declarationTypeName: () => null,
    // Enum member values are Field constants; this inventory reads no Param defaults.
    constant: createManagedConstantReader(bytes, layout, issues),
    selected: enumTokens,
  });
  appendManagedParseIssues(issues, fields.issues);
  const membersByType = new Map<
    string,
    ManagedFeatureEnum["members"][number][]
  >();
  const underlying = new Map<string, string | null>();
  for (const field of fields.fields) {
    const owner = field.declaring_type_token;
    if (owner === null) continue;
    if ((field.flags & STATIC_FIELD) === 0) {
      underlying.set(owner, field.signature.field_type);
      continue;
    }
    if (field.constant?.state !== "decoded") continue;
    const { value } = field.constant;
    if (typeof value !== "number" && typeof value !== "string") continue;
    const list = membersByType.get(owner) ?? [];
    list.push({ name: field.name, value: String(value) });
    membersByType.set(owner, list);
  }
  const memberNames = new Map<number, Map<string, string>>();
  for (const { row, type } of parsedTypes.types) {
    if (!enumTokens.has(type.token)) continue;
    const members = membersByType.get(type.token) ?? [];
    const name = typeNames.get(row) ?? type.full_name;
    report(0, name);
    const byValue = new Map<string, string>();
    for (const member of members) {
      report(1, member.name, member.value);
      if (!byValue.has(member.value)) byValue.set(member.value, member.name);
    }
    memberNames.set(row, byValue);
    enumRows.set(row, {
      type: name,
      token: type.token,
      underlying_type: underlying.get(type.token) ?? null,
      kind_name: KIND_NAME.test(type.name),
      members,
      argument_sites: 0,
    });
  }

  // Callees: their names and which parameters take a value type.
  const callees = new Map<string, Callee | null>();
  const methodName = (
    row: number,
    definition: ReturnType<typeof readMethodDefinitionRow>,
  ): string =>
    `${typeNames.get(methodOwner(row)) ?? "(no declaring type)"}.${readMethodDefinitionName(bytes, layout, definition)}`;
  const methodOwner = memberDeclaringTypeRowLookup(
    bytes,
    layout,
    6,
    memberLists,
  );
  const parametersOf = (blob: Buffer, scope: string): CalleeParameter[] =>
    budget.withTransientScope(() => {
      budget.admitTransient(blob.length * 256, null);
      const parsed = methodValueTypeParameters(blob, layout);
      if (!parsed.ok) {
        budget.reserve(ROW_BYTES, parsed.error.offset);
        issues.push({ ...parsed.error, scope });
        return [];
      }
      const parameters: CalleeParameter[] = [];
      for (const parameter of parsed.value) {
        const table = parameter?.coordinate.table;
        if (parameter === null || table === undefined) {
          budget.reserve(PARAMETER_SLOT_BYTES, null);
          parameters.push(null);
          continue;
        }
        const { row } = parameter.coordinate;
        const name =
          nameOf(table, row) ?? `valuetype:${String(parameter.value)}`;
        budget.reserve(
          PARAMETER_OBJECT_BYTES + jsonStringByteLength(name),
          null,
        );
        parameters.push({
          name,
          definition: table === TYPE_DEF_TABLE ? row : null,
        });
      }
      return parameters;
    });
  const calleeOf = (table: number, row: number): Callee | null => {
    const token = metadataToken(table, row);
    const cached = callees.get(token);
    if (cached !== undefined) return cached;
    let callee: Callee | null = null;
    if (table === METHOD_DEF_TABLE) {
      const definition = readMethodDefinitionRow(bytes, layout, row);
      const signature = readMetadataBlob(
        bytes,
        layout,
        definition.signatureIndex,
      );
      const name = methodName(row, definition);
      const parameters = parametersOf(
        signature,
        `metadata.MethodDef:${token}.Signature`,
      );
      budget.reserve(ROW_BYTES + jsonStringByteLength(name), null);
      callee = { name, parameters };
    } else if (table === MEMBER_REF_TABLE) {
      const member = readMemberReferenceRowFacts(bytes, layout, row);
      const memberName = readMetadataString(bytes, layout, member.nameIndex);
      const signature = readMetadataBlob(bytes, layout, member.signatureIndex);
      const parent =
        member.parent.kind === "valid"
          ? nameOf(member.parent.table, member.parent.row)
          : null;
      if (member.parent.kind !== "valid") {
        budget.reserve(ROW_BYTES, member.rowOffset);
        issues.push({
          code: "invalid-row",
          scope: `metadata.MemberRef:${token}.Class`,
          detail: `MemberRef ${token} has an invalid parent reference`,
          offset: member.rowOffset,
        });
      }
      const name = `${parent ?? "(unresolved type)"}.${memberName}`;
      const parameters = parametersOf(
        signature,
        `metadata.MemberRef:${token}.Signature`,
      );
      budget.reserve(ROW_BYTES + jsonStringByteLength(name), null);
      callee = { name, parameters };
    } else if (table === METHOD_SPEC_TABLE) {
      // A generic method instantiation calls its MethodDef or MemberRef.
      const cursor = metadataRowCursor(bytes, layout, METHOD_SPEC_TABLE, row);
      const method = decodeMetadataCodedIndex(
        cursor.readIndex(layout.codedIndexSize("MethodDefOrRef")),
        MANAGED_CODED_INDEXES.MethodDefOrRef.bits,
        MANAGED_CODED_INDEXES.MethodDefOrRef.tables,
        layout.rowCounts,
      );
      if (method.kind === "valid" && method.table !== METHOD_SPEC_TABLE)
        callee = calleeOf(method.table, method.row);
      else {
        budget.reserve(ROW_BYTES, cursor.start);
        issues.push({
          code: "invalid-row",
          scope: `metadata.MethodSpec:${token}.Method`,
          detail: `MethodSpec ${token} references an invalid MethodDefOrRef target`,
          offset: cursor.start,
        });
      }
      budget.reserve(ROW_BYTES, null);
    } else {
      budget.reserve(ROW_BYTES, null);
    }
    callees.set(token, callee);
    return callee;
  };

  const enumArguments: ManagedEnumArgument[] = [];
  /** Each #US literal's GUID form, or null, decided once. */
  const guids = new Map<number, string | null>();
  const guidLiterals: ManagedFeatureInventory["guid_literals"] = [];
  const guidOf = (reference: MetadataTokenFact): string | null => {
    const known = guids.get(reference.row);
    if (known !== undefined) return known;
    const literal = readMetadataUserString(bytes, layout, reference);
    appendManagedParseIssues(issues, literal.issues);
    const guid = GUID.exec(literal.value);
    const value = guid === null ? null : (guid[1] ?? guid[2]!).toLowerCase();
    budget.reserve(
      64 + (value === null ? 0 : jsonStringByteLength(value)),
      null,
    );
    guids.set(reference.row, value);
    return value;
  };
  /** Record each constant a call passes for an enum parameter, in IL order. */
  const recordArguments = (
    callee: Callee,
    pushed: readonly PushedConstant[],
    site: Omit<ManagedEnumArgument, keyof EnumArgumentFacts | "il_offset">,
  ): void => {
    for (const { parameter, value: raw, offset } of pushed) {
      const type = callee.parameters[parameter];
      if (type === null || type === undefined) continue;
      const local =
        type.definition === null ? undefined : enumRows.get(type.definition);
      // An unsigned enum's constant is pushed as its signed bit pattern.
      const bits = UNSIGNED_BITS.get(local?.underlying_type ?? "");
      const value =
        bits === undefined ? raw : BigInt.asUintN(bits, BigInt(raw)).toString();
      const member =
        type.definition === null
          ? null
          : (memberNames.get(type.definition)?.get(value) ?? null);
      report(
        1,
        type.name,
        value,
        site.method,
        callee.name,
        ...(member === null ? [] : [member]),
      );
      if (local !== undefined)
        enumRows.set(type.definition!, {
          ...local,
          argument_sites: local.argument_sites + 1,
        });
      enumArguments.push({
        enum: type.name,
        defined_here: local !== undefined,
        value,
        member,
        callee: callee.name,
        parameter,
        ...site,
        il_offset: offset,
      });
    }
  };
  const scanMethod = (
    definition: ReturnType<typeof readMethodDefinitionRow>,
    method: string,
  ): boolean => {
    const { instructions, il, scanned } = methodInstructions(
      bytes,
      pe,
      definition.rva,
      definition.implementation,
      budget,
    );
    const targets = branchTargets(instructions, il);
    const site = { method, method_token: definition.token };
    for (const [
      index,
      { opcode, reference, offset },
    ] of instructions.entries()) {
      if (reference === null) continue;
      if (opcode === "ldstr" && reference.table === USER_STRING_TABLE) {
        const value = guidOf(reference);
        if (value === null) continue;
        report(1, value, method);
        guidLiterals.push({ value, ...site, il_offset: offset });
      } else if (CALLS.has(opcode)) {
        const callee = calleeOf(reference.table, reference.row);
        if (callee?.parameters.some((type) => type !== null) === true)
          recordArguments(
            callee,
            pushedConstants(
              instructions,
              index,
              targets,
              callee.parameters.length,
            ),
            site,
          );
      }
    }
    return scanned;
  };

  const methodRows = layout.table(METHOD_DEF_TABLE)?.rowCount ?? 0;
  let undecoded = 0;
  for (let row = 1; row <= methodRows; row += 1) {
    const definition = readMethodDefinitionRow(bytes, layout, row);
    budget.withTransientScope(() => {
      try {
        if (!scanMethod(definition, methodName(row, definition)))
          undecoded += 1;
      } catch (cause: unknown) {
        // A budget stops the whole call; a malformed body is one omission.
        const malformed =
          (cause instanceof ManagedReaderFailure &&
            !(cause instanceof ManagedRepresentationFailure)) ||
          (cause instanceof ParseFailureError &&
            cause.failure.kind !== "limit");
        if (!malformed) throw cause;
        undecoded += 1;
      }
    });
  }

  const coverage = new CoverageAccumulator().recordComplete();
  const limitations = [
    "Enum arguments are constants pushed directly before a call for a value-type parameter; values computed, loaded from fields or locals, or merged across branches are not attributed.",
    "Enums referenced from other assemblies keep their names but not their member names; inventory the defining assembly to resolve them.",
    "GUID literals are ldstr strings in GUID form; GUIDs built from integers or byte arrays are not reported.",
  ];
  if (undecoded > 0) {
    limitations.push(
      `${String(undecoded)} method(s) could not be decoded completely and were not searched in full.`,
    );
    coverage.recordOmission("undecoded methods");
  }
  // readTypeDefinitions already carries the member-list issues.
  if (issues.length > 0) {
    limitations.push(
      `${String(issues.length)} metadata issue(s) leave some names, signatures, members or literals uncertain.`,
    );
    coverage.recordOmission("metadata issues");
  }
  return {
    artifact,
    enums: [...enumRows.values()],
    enum_arguments: enumArguments,
    guid_literals: guidLiterals,
    coverage: {
      status: coverage.finalizeKnown(),
      methods: methodRows,
      undecoded_methods: undecoded,
    },
    limitations,
  };
};

/**
 * {@link recover}, with the managed reader's refusals as parse failures: a
 * representation budget is a named limit, other issues malformed or
 * unsupported input.
 */
export const inventoryManagedFeatures = (
  ...args: Parameters<typeof recover>
): ManagedFeatureInventory => {
  try {
    return recover(...args);
  } catch (cause: unknown) {
    if (cause instanceof ManagedRepresentationFailure)
      throw decodeLimit(
        MANAGED_FEATURE_INVENTORY_FORMAT,
        cause.message,
        {
          name: "max_metadata_representation_bytes",
          maximum:
            args[2].max_metadata_representation_bytes ??
            DEFAULT_MANAGED_REPRESENTATION_BYTES,
        },
        { cause },
      );
    if (!(cause instanceof ManagedReaderFailure)) throw cause;
    const failure = managedIssueTargetFailure(cause.issue);
    const site = {
      cause,
      field: cause.issue.scope,
      ...(cause.issue.offset === null ? {} : { offset: cause.issue.offset }),
    };
    if (failure?.kind === "unsupported")
      throw unsupportedInput(MANAGED_FEATURE_INVENTORY_FORMAT, cause.message, {
        ...site,
        undecodedContent: true,
      });
    throw malformedInput(MANAGED_FEATURE_INVENTORY_FORMAT, cause.message, site);
  }
};
