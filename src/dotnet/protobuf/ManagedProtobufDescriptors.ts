import {
  fromBinary,
  toBinary,
  type DescFile,
  type DescMessage,
} from "@bufbuild/protobuf";
import { BinaryReader as WireReader, WireType } from "@bufbuild/protobuf/wire";
import { err, ok, type Result } from "../../domain/result.js";
import * as wellKnown from "@bufbuild/protobuf/wkt";
import {
  FileDescriptorProtoSchema,
  type FileDescriptorProto,
} from "@bufbuild/protobuf/wkt";

import { CoverageAccumulator } from "../../domain/coverageAccumulator.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { managedDecodeBudget } from "../../domain/managed/managedDecodeBudget.js";
import { DEFAULT_MANAGED_REPRESENTATION_BYTES } from "../../domain/managed/managedInspectionLimits.js";
import {
  metadataRowCursor,
  readMetadataString,
  readMetadataUserString,
} from "../../domain/managed/managedMetadataHeaps.js";
import { readManagedMetadataLayout } from "../../domain/managed/managedMetadataLayout.js";
import { readMemberReferenceRowFacts } from "../../domain/managed/managedMemberReferenceRows.js";
import { readManagedPeLayout } from "../../domain/managed/managedPeReader.js";
import { ManagedRepresentationFailure } from "../../domain/managed/managedDecodeBudget.js";
import {
  ManagedReaderFailure,
  managedIssueTargetFailure,
} from "../../domain/managed/managedReaderFailure.js";
import { readTypeMemberListFacts } from "../../domain/managed/managedTypeMemberLists.js";
import { memberDeclaringTypeRowLookup } from "../../domain/managed/managedMemberOwnership.js";
import {
  PROTOBUF_DESCRIPTORS_FORMAT,
  type ProtobufDescriptors,
  type RecoverProtobufDescriptorsInput,
  type RecoveredProtobufDescriptor,
} from "../../domain/managed/protobufDescriptors.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  unsupportedInput,
} from "../../domain/parseFailure.js";
import { methodBody } from "../ManagedMethodBodyReader.js";
import {
  readMethodDefinitionName,
  readMethodDefinitionRow,
} from "../ManagedMethodDefinitionRows.js";

/** ECMA-335 tables this reader resolves. */
const TYPE_REF_TABLE = 0x01;
const MEMBER_REF_TABLE = 0x0a;
const USER_STRING_TABLE = 0x70;
/** A descriptor's base64 text is at most this many times its decoded bytes, plus padding. */
const BASE64_EXPANSION = 4 / 3;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

/** The FileDescriptorProtos protobuf-es bundles, by file name. */
const WELL_KNOWN_FILES: ReadonlyMap<string, FileDescriptorProto> = new Map(
  Object.values(wellKnown)
    .filter(
      (value): value is DescFile =>
        typeof value === "object" &&
        value !== null &&
        "kind" in value &&
        value.kind === "file",
    )
    .map(({ proto }) => [proto.name, proto]),
);

const sha256 = (bytes: Uint8Array): string => sha256Hex(bytes);

/** Accounted bytes for each message object a decoded descriptor creates. */
const DESCRIPTOR_OBJECT_BYTES = 256;

/** Each message field's nested schema, by field number. */
const nestedSchemas = new WeakMap<
  DescMessage,
  ReadonlyMap<number, DescMessage>
>();
const nestedSchemaOf = (
  schema: DescMessage,
): ReadonlyMap<number, DescMessage> => {
  let fields = nestedSchemas.get(schema);
  if (fields === undefined) {
    fields = new Map(
      schema.fields.flatMap((field) =>
        field.fieldKind === "message"
          ? [[field.number, field.message] as const]
          : field.fieldKind === "list" && field.listKind === "message"
            ? [[field.number, field.message] as const]
            : [],
      ),
    );
    nestedSchemas.set(schema, fields);
  }
  return fields;
};

/**
 * Walk a FileDescriptorProto's wire form along its schema and charge every
 * nested message before the SDK builds them, in one pass over the bytes.
 */
const descriptorShape = (
  bytes: Uint8Array,
  charge: (objects: number) => void,
  maxDepth: number,
): Result<null, string> => {
  const walk = (schema: DescMessage, span: Uint8Array, depth: number): void => {
    if (depth > maxDepth)
      throw decodeLimit(
        PROTOBUF_DESCRIPTORS_FORMAT,
        `A descriptor nests messages deeper than max_descriptor_depth=${String(maxDepth)}`,
        { name: "max_descriptor_depth", maximum: maxDepth },
      );
    const reader = new WireReader(span);
    const nested = nestedSchemaOf(schema);
    while (reader.pos < reader.len) {
      const [number, wireType] = reader.tag();
      const child = nested.get(number);
      if (child !== undefined && wireType === WireType.LengthDelimited) {
        charge(1);
        walk(child, reader.bytes(), depth + 1);
      } else reader.skip(wireType, number);
    }
  };
  try {
    charge(1);
    walk(FileDescriptorProtoSchema, bytes, 0);
    return ok(null);
  } catch (cause: unknown) {
    // Budgets stop the call; anything else means the bytes are not a descriptor.
    if (
      cause instanceof ManagedRepresentationFailure ||
      (cause instanceof ParseFailureError && cause.failure.kind === "limit")
    )
      throw cause;
    return err("the decoded bytes are not a FileDescriptorProto");
  }
};

/** One `repeated FileDescriptorProto file = 1` entry of a FileDescriptorSet. */
const setEntry = (file: Uint8Array): Buffer => {
  const length: number[] = [];
  let left = file.length;
  while (left >= 0x80) {
    length.push((left & 0x7f) | 0x80);
    left >>>= 7;
  }
  length.push(left);
  return Buffer.concat([Buffer.of(0x0a, ...length), file]);
};

interface Recovered {
  readonly summary: RecoveredProtobufDescriptor;
  readonly bytes: Uint8Array;
}

const summarize = (
  proto: FileDescriptorProto,
  bytes: Uint8Array,
  type: string,
  methodToken: string,
  source: RecoveredProtobufDescriptor["source"],
): RecoveredProtobufDescriptor => ({
  type,
  method_token: methodToken,
  source,
  file: proto.name,
  package: proto.package,
  syntax: proto.syntax === "" ? "proto2" : proto.syntax,
  dependencies: [...proto.dependency],
  message_types: proto.messageType.map(({ name }) => name),
  enum_types: proto.enumType.map(({ name }) => name),
  services: proto.service.map((service) => ({
    name: service.name,
    methods: service.method.map((method) => ({
      name: method.name,
      input_type: method.inputType,
      output_type: method.outputType,
      client_streaming: method.clientStreaming,
      server_streaming: method.serverStreaming,
    })),
  })),
  bytes: bytes.length,
  sha256: sha256(bytes),
});

/**
 * Recover the protobuf FileDescriptorProtos a managed assembly embeds the way
 * Google.Protobuf's generated `<File>Reflection` classes do: a static
 * constructor that concatenates string literals and passes them to
 * `System.Convert.FromBase64String`. The literals are read from the CIL in
 * order; nothing is loaded or run, and obfuscated or computed strings are
 * out of reach.
 */
const recover = (
  bytes: Buffer,
  artifact: ProtobufDescriptors["artifact"],
  input: Pick<
    RecoverProtobufDescriptorsInput,
    | "max_descriptor_bytes"
    | "max_descriptor_depth"
    | "max_metadata_representation_bytes"
  >,
): ProtobufDescriptors => {
  const pe = readManagedPeLayout(bytes);
  if (pe.cli === null)
    throw unsupportedInput(
      PROTOBUF_DESCRIPTORS_FORMAT,
      "The file is not a managed assembly with a CLI header",
      { field: "cli-header" },
    );
  const layout = readManagedMetadataLayout(
    bytes,
    pe.rvaToOffset(pe.cli.metadata.rva, pe.cli.metadata.size, "cli.metadata"),
    pe.cli.metadata.size,
    input.max_metadata_representation_bytes,
  );
  const memberLists = readTypeMemberListFacts(bytes, layout);
  const budget = managedDecodeBudget(layout);
  const maxBase64 =
    Math.ceil(input.max_descriptor_bytes * BASE64_EXPANSION) + 4;

  // A call resolves to System.Convert.FromBase64String through its MemberRef.
  const fromBase64 = new Map<number, boolean>();
  const isFromBase64 = (table: number, row: number): boolean => {
    if (table !== MEMBER_REF_TABLE) return false;
    const known = fromBase64.get(row);
    if (known !== undefined) return known;
    const member = readMemberReferenceRowFacts(bytes, layout, row);
    let matches = false;
    if (
      readMetadataString(bytes, layout, member.nameIndex) ===
        "FromBase64String" &&
      member.parent.kind === "valid" &&
      member.parent.table === TYPE_REF_TABLE
    ) {
      const cursor = metadataRowCursor(
        bytes,
        layout,
        TYPE_REF_TABLE,
        member.parent.row,
      );
      cursor.readIndex(layout.codedIndexSize("ResolutionScope"));
      const name = readMetadataString(
        bytes,
        layout,
        cursor.readIndex(layout.stringIndexSize),
      );
      const namespace = readMetadataString(
        bytes,
        layout,
        cursor.readIndex(layout.stringIndexSize),
      );
      matches = name === "Convert" && namespace === "System";
    }
    fromBase64.set(row, matches);
    return matches;
  };

  const recovered: Recovered[] = [];
  const rejected: ProtobufDescriptors["rejected"] = [];
  const seenFiles = new Set<string>();
  let staticConstructors = 0;
  let decodeSites = 0;
  let unreadable = 0;
  let duplicates = 0;
  let descriptorBytes = 0;

  const admit = (text: string, type: string, methodToken: string): void => {
    decodeSites += 1;
    const reject = (reason: string): void => {
      rejected.push({ type, method_token: methodToken, reason });
    };
    if (text.length % 4 !== 0 || !BASE64.test(text))
      return reject("the concatenated literals are not base64");
    const decoded = Buffer.from(text, "base64");
    descriptorBytes += decoded.length;
    if (descriptorBytes > input.max_descriptor_bytes)
      throw decodeLimit(
        PROTOBUF_DESCRIPTORS_FORMAT,
        `Recovered descriptors exceed max_descriptor_bytes=${String(input.max_descriptor_bytes)}`,
        { name: "max_descriptor_bytes", maximum: input.max_descriptor_bytes },
      );
    // Every nested message the SDK would build counts first, so a small
    // descriptor cannot expand into millions of objects.
    const shape = descriptorShape(
      decoded,
      (objects) => budget.reserve(objects * DESCRIPTOR_OBJECT_BYTES, null),
      input.max_descriptor_depth,
    );
    if (!shape.ok) return reject(shape.error);
    let proto: FileDescriptorProto;
    try {
      // The walk above admitted this depth; the SDK must not refuse it.
      proto = fromBinary(FileDescriptorProtoSchema, decoded, {
        recursionLimit: input.max_descriptor_depth + 1,
      });
    } catch {
      return reject("the decoded bytes are not a FileDescriptorProto");
    }
    if (proto.name === "")
      return reject("the FileDescriptorProto names no file");
    if (seenFiles.has(proto.name)) {
      duplicates += 1;
      return;
    }
    seenFiles.add(proto.name);
    recovered.push({
      summary: summarize(proto, decoded, type, methodToken, "assembly"),
      bytes: decoded,
    });
  };

  // Walk physical MethodDef rows; a MethodPtr table can reorder the type
  // lists, so each owner comes from the shared ownership lookup.
  const ownerOf = memberDeclaringTypeRowLookup(bytes, layout, 6, memberLists);
  const methodRows = layout.table(6)?.rowCount ?? 0;
  for (let row = 1; row <= methodRows; row += 1) {
    {
      const definition = readMethodDefinitionRow(bytes, layout, row);
      if (readMethodDefinitionName(bytes, layout, definition) !== ".cctor")
        continue;
      staticConstructors += 1;
      if (definition.rva === 0) continue;
      const owner = memberLists.entries[ownerOf(row) - 1]?.source;
      const type =
        owner === undefined
          ? "(no declaring type)"
          : [
              readMetadataString(bytes, layout, owner.namespaceIndex),
              readMetadataString(bytes, layout, owner.nameIndex),
            ]
              .filter((part) => part !== "")
              .join(".");
      try {
        const { tokenInstructions, scanned } = methodBody(
          bytes,
          pe,
          definition.rva,
          {
            implementation: definition.implementation,
            budget,
            metadataLayout: layout,
            methodToken: definition.token,
            memberRefKinds: new Map(),
          },
        );
        // Literals since the last decode site; one literal may be loaded many
        // times, so their length counts before anything is joined.
        let literals: string[] = [];
        let literalChars = 0;
        for (const instruction of tokenInstructions) {
          const { reference } = instruction;
          if (
            instruction.opcode === "ldstr" &&
            reference.table === USER_STRING_TABLE
          ) {
            const value = readMetadataUserString(
              bytes,
              layout,
              reference,
            ).value;
            literalChars += value.length;
            if (literalChars > maxBase64)
              throw decodeLimit(
                PROTOBUF_DESCRIPTORS_FORMAT,
                `A static constructor's literals exceed what max_descriptor_bytes=${String(input.max_descriptor_bytes)} can decode`,
                {
                  name: "max_descriptor_bytes",
                  maximum: input.max_descriptor_bytes,
                },
              );
            literals.push(value);
          } else if (
            (instruction.opcode === "call" ||
              instruction.opcode === "callvirt") &&
            isFromBase64(reference.table, reference.row)
          ) {
            admit(literals.join(""), type, definition.token);
            literals = [];
            literalChars = 0;
          }
        }
        // An incompletely decoded body may hide a decode site.
        if (!scanned) unreadable += 1;
      } catch (cause: unknown) {
        // A budget stops the whole call; a malformed body is one omission.
        if (
          !(cause instanceof ManagedReaderFailure) ||
          cause instanceof ManagedRepresentationFailure
        )
          throw cause;
        unreadable += 1;
      }
    }
  }

  // Dependencies first; well-known imports come from the bundled descriptors.
  const byName = new Map(recovered.map((file) => [file.summary.file, file]));
  const ordered: Recovered[] = [];
  const visited = new Set<string>();
  const missing = new Set<string>();
  const visit = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    const own = byName.get(file);
    const bundled = own === undefined ? WELL_KNOWN_FILES.get(file) : undefined;
    if (own === undefined && bundled === undefined) {
      missing.add(file);
      return;
    }
    const dependencies = own?.summary.dependencies ?? bundled?.dependency ?? [];
    for (const dependency of dependencies) visit(dependency);
    if (own !== undefined) ordered.push(own);
    else if (bundled !== undefined) {
      const encoded = toBinary(FileDescriptorProtoSchema, bundled);
      ordered.push({
        summary: summarize(bundled, encoded, "", "", "well-known"),
        bytes: encoded,
      });
    }
  };
  for (const { summary } of recovered) visit(summary.file);
  const set =
    ordered.length === 0
      ? null
      : Buffer.concat(ordered.map(({ bytes: file }) => setEntry(file)));

  const limitations: string[] = [];
  const coverage = new CoverageAccumulator().recordComplete();
  if (recovered.length === 0)
    limitations.push(
      "No static constructor passes literal strings to System.Convert.FromBase64String as a FileDescriptorProto; descriptors may be absent, obfuscated or built at run time.",
    );
  if (rejected.length > 0)
    limitations.push(
      `${String(rejected.length)} FromBase64String site(s) do not decode to a FileDescriptorProto and are listed as rejected.`,
    );
  if (memberLists.issues.length > 0) {
    limitations.push(
      `${String(memberLists.issues.length)} TypeDef member list(s) are malformed; static constructors they cover may be attributed to no type.`,
    );
    coverage.recordOmission("malformed member lists");
  }
  if (unreadable > 0) {
    limitations.push(
      `${String(unreadable)} static constructor(s) could not be decoded and were not searched.`,
    );
    coverage.recordOmission("unreadable static constructors");
  }
  if (duplicates > 0)
    limitations.push(
      `${String(duplicates)} descriptor(s) repeat an earlier file name; only the first is listed.`,
    );
  if (missing.size > 0) {
    limitations.push(
      `${String(missing.size)} imported file(s) were neither recovered nor bundled; a registry built from the set lacks them.`,
    );
    coverage.recordOmission("missing dependencies");
  }
  return {
    artifact,
    descriptors: ordered.map(({ summary }) => summary),
    descriptor_set:
      set === null
        ? null
        : {
            bytes: set.length,
            sha256: sha256(set),
            base64: set.toString("base64"),
          },
    missing_dependencies: [...missing].sort(),
    rejected,
    coverage: {
      status: coverage.finalizeKnown(),
      static_constructors: staticConstructors,
      decode_sites: decodeSites,
    },
    limitations,
  };
};

/**
 * {@link recover}, with the managed reader's refusals as parse failures: a
 * representation budget is a named limit, other issues malformed or
 * unsupported input.
 */
export const recoverProtobufDescriptors = (
  ...args: Parameters<typeof recover>
): ProtobufDescriptors => {
  try {
    return recover(...args);
  } catch (cause: unknown) {
    if (cause instanceof ManagedRepresentationFailure)
      throw decodeLimit(
        PROTOBUF_DESCRIPTORS_FORMAT,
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
      throw unsupportedInput(PROTOBUF_DESCRIPTORS_FORMAT, cause.message, {
        ...site,
        undecodedContent: true,
      });
    throw malformedInput(PROTOBUF_DESCRIPTORS_FORMAT, cause.message, site);
  }
};
