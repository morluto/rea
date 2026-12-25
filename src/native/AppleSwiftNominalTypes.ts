import { hexLiteral as hex } from "../domain/hexLiteral.js";
import { malformedInput } from "../domain/parseFailure.js";
import type {
  NativeMetadataEvidence,
  NativeMetadataLocation,
  ObjcSwiftMetadata,
} from "../domain/native/objcSwiftMetadata.js";
import {
  issue,
  type FacetDecodeFacts,
} from "../domain/apple/appleDispatchDecodeFacts.js";
import {
  unresolvedSwiftRelativeReason,
  type SwiftRelativeField,
  type SwiftRelativeValue,
} from "./AppleSwiftDispatchFacets.js";
import { expectedAppleMetadataReadFailure } from "./AppleMetadataReadFailure.js";

export interface SwiftNominalReaders {
  u32(address: bigint): number;
  relative(address: bigint, kind: SwiftRelativeField): SwiftRelativeValue;
  string(address: bigint): string;
  location(address: bigint): NativeMetadataLocation;
  evidence(address: bigint, description: string): NativeMetadataEvidence[];
  executable(address: bigint): boolean;
  admit(): boolean;
}

export const SWIFT_TYPE_RECORD_SECTIONS: ReadonlySet<string> = new Set([
  "__swift5_types",
  "__swift5_types2",
]);

export interface SwiftTypeRecord {
  readonly address: bigint;
  readonly section: string;
}

export interface SwiftNominalDescriptor {
  readonly record: bigint;
  readonly descriptor: bigint;
  readonly flags: number;
  readonly name: string;
  readonly context: SwiftContextFacts;
}

export interface SwiftNominalRecordFailure {
  readonly record: bigint;
  readonly message: string;
}

export interface SwiftNominalVisitor {
  descriptor(descriptor: SwiftNominalDescriptor): void;
  failure(failure: SwiftNominalRecordFailure): void;
}

const FACET = "swift_declarations";
const CLASS = 16;
const STRUCT = 17;
const ENUM = 18;
const MODULE = 0;
const EXTENSION = 1;
const ANONYMOUS = 2;
const PROTOCOL = 3;
const GENERIC = 0x80;
const CLASS_IS_ACTOR = 0x80;
const MAXIMUM_CONTEXT_DEPTH = 32;
const MAXIMUM_QUALIFIED_NAME_LENGTH = 4096;

export interface SwiftContextFacts {
  readonly module: string | null;
  readonly path: string | null;
  readonly depth: number;
  readonly anonymous: boolean;
  readonly reason: string | null;
  readonly walkLimited: boolean;
}

const unresolved = (
  reason: string,
  walkLimited = false,
): SwiftContextFacts => ({
  module: null,
  path: null,
  depth: 0,
  anonymous: false,
  reason,
  walkLimited,
});

const tooDeep = (): SwiftContextFacts =>
  unresolved(
    `Swift context parent chain exceeds ${MAXIMUM_CONTEXT_DEPTH} contexts or is cyclic`,
  );

export const createSwiftContextReader = (
  read: Pick<SwiftNominalReaders, "u32" | "relative" | "string">,
) => {
  const contexts = new Map<bigint, SwiftContextFacts>();
  const names = new Map<bigint, string>();

  const namedContext = (
    descriptor: bigint,
    field: "typeName" | "protocolName",
  ): string => {
    const known = names.get(descriptor);
    if (known !== undefined) return known;
    const value = read.relative(descriptor + 8n, field);
    if (value.kind !== "target")
      throw malformedInput(
        "macho",
        unresolvedSwiftRelativeReason(value, field),
      );
    const name = read.string(value.target);
    if (name.length === 0)
      throw malformedInput(
        "macho",
        `Swift ${field === "protocolName" ? "protocol" : "type"} descriptor name is empty`,
      );
    names.set(descriptor, name);
    return name;
  };

  const parentOf = (context: bigint, walk: number): SwiftContextFacts => {
    const value = read.relative(context + 4n, "contextParent");
    if (value.kind === "target") return contextOf(value.target, walk + 1);
    return unresolved(
      value.kind === "null"
        ? "Swift context descriptor has no parent module"
        : unresolvedSwiftRelativeReason(value, "contextParent"),
    );
  };

  const child = (
    parent: SwiftContextFacts,
    facts: Partial<SwiftContextFacts>,
  ): SwiftContextFacts => {
    if (parent.depth + 1 > MAXIMUM_CONTEXT_DEPTH)
      return { ...tooDeep(), walkLimited: parent.walkLimited };
    const next = {
      ...parent,
      depth: parent.reason === null ? parent.depth + 1 : 0,
      ...facts,
    };
    return next.path !== null &&
      next.path.length > MAXIMUM_QUALIFIED_NAME_LENGTH
      ? {
          ...next,
          path: null,
          reason:
            next.reason ??
            `Swift qualified type name exceeds ${MAXIMUM_QUALIFIED_NAME_LENGTH} characters`,
        }
      : next;
  };

  const readContext = (context: bigint, walk: number): SwiftContextFacts => {
    const kind = read.u32(context) & 31;
    switch (kind) {
      case MODULE: {
        const value = read.relative(context + 8n, "moduleName");
        if (value.kind !== "target")
          return unresolved(unresolvedSwiftRelativeReason(value, "moduleName"));
        const module = read.string(value.target);
        return module.length === 0
          ? unresolved("Swift module context name is empty")
          : {
              module,
              path: "",
              depth: 1,
              anonymous: false,
              reason: null,
              walkLimited: false,
            };
      }
      case PROTOCOL:
      case CLASS:
      case STRUCT:
      case ENUM: {
        const name = namedContext(
          context,
          kind === PROTOCOL ? "protocolName" : "typeName",
        );
        const parent = parentOf(context, walk);
        return child(parent, {
          path:
            parent.path === null
              ? null
              : parent.path === ""
                ? name
                : `${parent.path}.${name}`,
        });
      }
      case ANONYMOUS:
        return child(parentOf(context, walk), { anonymous: true });
      case EXTENSION: {
        const parent = parentOf(context, walk);
        return child(parent, {
          path: null,
          reason:
            parent.reason ??
            "Swift type is declared in an extension whose extended type is not demangled",
        });
      }
      default:
        return unresolved(`Unsupported Swift context descriptor kind ${kind}`);
    }
  };

  const contextOf = (context: bigint, walk: number): SwiftContextFacts => {
    const known = contexts.get(context);
    if (known !== undefined) return known;
    if (walk > MAXIMUM_CONTEXT_DEPTH)
      return { ...tooDeep(), walkLimited: true };
    let facts: SwiftContextFacts;
    try {
      facts = readContext(context, walk);
    } catch (cause) {
      const reason = expectedAppleMetadataReadFailure(cause);
      if (reason === null) throw cause;
      facts = unresolved(reason);
    }
    if (!facts.walkLimited) contexts.set(context, facts);
    return facts;
  };

  return {
    typeName: (descriptor: bigint) => namedContext(descriptor, "typeName"),
    protocolName: (descriptor: bigint) =>
      namedContext(descriptor, "protocolName"),
    contextOf: (descriptor: bigint) => contextOf(descriptor, 0),
  };
};
export type SwiftContextReader = ReturnType<typeof createSwiftContextReader>;

export const decodeSwiftNominalTypes = (input: {
  readers: SwiftNominalReaders;
  entries: readonly SwiftTypeRecord[];
  result: ObjcSwiftMetadata;
  visitor: SwiftNominalVisitor;
  contextReader: SwiftContextReader;
}): FacetDecodeFacts => {
  const { readers: read, result, visitor } = input;
  const issues = [] as ReturnType<typeof issue>[];
  const { typeName, contextOf } = input.contextReader;
  let examined = 0;
  let decoded = 0;

  const accessorOf = (
    descriptor: bigint,
  ): { address: string | null; reason: string | null } => {
    try {
      const value = read.relative(descriptor + 12n, "typeAccessFunction");
      if (value.kind === "null") return { address: null, reason: null };
      if (value.kind !== "target")
        return {
          address: null,
          reason: unresolvedSwiftRelativeReason(value, "typeAccessFunction"),
        };
      return read.executable(value.target)
        ? { address: hex(value.target), reason: null }
        : {
            address: null,
            reason: `Swift metadata accessor ${hex(value.target)} is not in executable mapped code`,
          };
    } catch (cause) {
      const reason = expectedAppleMetadataReadFailure(cause);
      if (reason === null) throw cause;
      return { address: null, reason };
    }
  };

  for (const { address: record, section } of input.entries) {
    if (!read.admit()) {
      issues.push(
        issue(
          FACET,
          "record_budget_exhausted",
          "max_records_reached",
          hex(record),
        ),
      );
      break;
    }
    examined++;
    let descriptor: bigint;
    let kind: number | null = null;
    let flags: number;
    let name: string;
    try {
      const value = read.relative(record, "typeMetadataRecord");
      if (value.kind !== "target")
        throw malformedInput(
          "macho",
          unresolvedSwiftRelativeReason(value, "typeMetadataRecord"),
        );
      descriptor = value.target;
      flags = read.u32(descriptor);
      kind = flags & 31;
      if (kind !== CLASS && kind !== STRUCT && kind !== ENUM) {
        issues.push(
          issue(
            FACET,
            "unsupported_type_descriptor_kind",
            `Unsupported Swift type descriptor kind ${kind}`,
            hex(record),
          ),
        );
        continue;
      }
      name = typeName(descriptor);
    } catch (cause) {
      const message = expectedAppleMetadataReadFailure(cause);
      if (message === null) throw cause;
      if (kind === null || kind === CLASS) visitor.failure({ record, message });
      issues.push(issue(FACET, "type_decode_failed", message, hex(record)));
      continue;
    }
    const context = contextOf(descriptor);
    visitor.descriptor({ record, descriptor, flags, name, context });
    const accessor = accessorOf(descriptor);
    const reason = context.reason ?? accessor.reason;
    result.swift_decls.push({
      kind:
        kind === STRUCT
          ? "struct"
          : kind === ENUM
            ? "enum"
            : ((flags >>> 16) & CLASS_IS_ACTOR) !== 0
              ? "actor"
              : "class",
      name,
      qualified_name:
        context.path === null || context.path === "" ? null : context.path,
      module: context.module,
      generic: (flags & GENERIC) !== 0,
      anonymous_context: context.anonymous,
      accessor_address: accessor.address,
      location: read.location(descriptor),
      decode:
        reason === null
          ? { status: "decoded", reason: null }
          : { status: "partial", reason },
      evidence: read.evidence(
        record,
        `Swift ${section} record of the nominal type descriptor at location`,
      ),
    });
    if (reason === null) decoded++;
    else
      issues.push(
        issue(FACET, "type_context_unresolved", reason, hex(descriptor)),
      );
  }
  return {
    facet: FACET,
    examined,
    decoded,
    exhaustive: issues.length === 0,
    issues,
  };
};
