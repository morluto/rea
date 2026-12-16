import { appendToMapList } from "../domain/appendToMapList.js";
import { hexLiteral as hex } from "../domain/hexLiteral.js";
import type { Il2cppGenericMethodInstance } from "../domain/il2cpp/il2cppMetadata.js";
import { Il2cppBinaryFormatFailure } from "./Il2cppBinaryFormat.js";
import {
  hasPointerArrayCoverage,
  isExecutable,
  readPointer,
  readSlot,
  readUInt32,
  type NativeImage,
} from "./Il2cppBinaryImage.js";
import { createMethodSpecNamer } from "./Il2cppBinaryTypes.js";
import type { Il2cppBinaryReadOptions } from "./Il2cppBinaryFile.js";
import { IL2CPP_GENERIC_INSTANCE_MINIMUM_BYTES } from "./Il2cppMetadataAdmission.js";
import type {
  Il2cppMetadataDecoded,
  Il2cppMetadataLinkFacts,
} from "./Il2cppMetadataFile.js";

export interface Il2cppGenericMethodIssue {
  readonly row: number;
  readonly address: string;
  readonly message: string;
}

export interface Il2cppGenericMethodLink {
  readonly generic_method_pointers_field: bigint | null;
  readonly generic_method_pointers_count: number | null;
  readonly generic_method_table: bigint;
  readonly generic_method_table_count: number;
  readonly generic_method_table_stride: 12 | 16 | null;
  readonly method_specs_count: number;
  readonly generic_insts_count: number;
  readonly instances: Il2cppGenericMethodInstance[];
  readonly issues: Il2cppGenericMethodIssue[];
}

const CODE_REGISTRATION_LAYOUTS: Readonly<
  Record<
    number,
    readonly { readonly modules: number; readonly stride: 12 | 16 }[]
  >
> = {
  27: [
    { modules: 96, stride: 12 },
    { modules: 104, stride: 16 },
  ],
  29: [
    { modules: 104, stride: 16 },
    { modules: 120, stride: 16 },
  ],
  31: [
    { modules: 104, stride: 16 },
    { modules: 120, stride: 16 },
  ],
};

export const genericMethodLayouts = (version: number) => {
  const layouts = CODE_REGISTRATION_LAYOUTS[version];
  if (layouts === undefined)
    throw new Il2cppBinaryFormatFailure(
      "generic-methods-unsupported",
      `generic method instances are not decoded for metadata version ${version}`,
    );
  return layouts;
};

export const GENERIC_TABLE_LIMIT = 0x1000000;
const BATCH = 256;
const MAX_ADDRESS = 0xffffffffffffffffn;

export function* linkGenericMethodsSteps(
  image: NativeImage,
  metadata: Il2cppMetadataDecoded,
  facts: Il2cppMetadataLinkFacts,
  modulesField: bigint | null,
  metadataRegistration: bigint | null,
  options: Il2cppBinaryReadOptions,
): Generator<void, Il2cppGenericMethodLink> {
  const version = metadata.metadata_version;
  const layouts = genericMethodLayouts(version);
  if (modulesField === null)
    throw new Il2cppBinaryFormatFailure(
      "generic-methods-unsupported",
      "this binary keeps no static CodeRegistration, so genericMethodPointers cannot be located",
    );
  if (metadataRegistration === null)
    throw new Il2cppBinaryFormatFailure(
      "generic-methods-unsupported",
      "this binary keeps no static MetadataRegistration, so genericMethodTable cannot be located",
    );
  const word = (address: bigint) => readPointer(image, address);
  const count = (address: bigint) => {
    const value = word(address);
    return value === null || value > BigInt(GENERIC_TABLE_LIMIT)
      ? null
      : Number(value);
  };
  const i32 = (address: bigint) => {
    const value = readUInt32(image, address);
    return typeof value === "number" ? value | 0 : null;
  };
  const genericInstsCount = count(metadataRegistration + 16n);
  const genericInsts = word(metadataRegistration + 24n);
  const tableCount = count(metadataRegistration + 32n);
  const table = word(metadataRegistration + 40n);
  const specsCount = count(metadataRegistration + 64n);
  const specs = word(metadataRegistration + 72n);
  if (
    genericInstsCount === null ||
    genericInsts === null ||
    tableCount === null ||
    table === null ||
    specsCount === null ||
    specs === null ||
    (genericInstsCount > 0 &&
      !hasPointerArrayCoverage(image, genericInsts, genericInstsCount))
  )
    throw new Il2cppBinaryFormatFailure(
      "generic-method-registration-not-found",
      `MetadataRegistration at 0x${metadataRegistration.toString(16)} holds no readable genericInsts, genericMethodTable and methodSpecs fields`,
    );
  options.beforeText?.(tableCount * IL2CPP_GENERIC_INSTANCE_MINIMUM_BYTES);
  if (tableCount === 0)
    return {
      generic_method_pointers_field: null,
      generic_method_pointers_count: null,
      generic_method_table: table,
      generic_method_table_count: 0,
      generic_method_table_stride: null,
      method_specs_count: specsCount,
      generic_insts_count: genericInstsCount,
      instances: [],
      issues: [],
    };
  const candidates: {
    field: bigint;
    pointers: bigint;
    pointersCount: number;
    stride: 12 | 16;
  }[] = [];
  for (const layout of layouts) {
    const start = modulesField - BigInt(layout.modules);
    const wrappers = count(start);
    const wrapperArray = word(start + 8n);
    const pointersCount = count(start + 16n);
    const pointers = word(start + 24n);
    const invokers = count(start + (layout.stride === 16 ? 40n : 32n));
    if (
      wrappers === null ||
      wrapperArray === null ||
      pointersCount === null ||
      pointers === null ||
      invokers === null ||
      (wrappers > 0 && !hasPointerArrayCoverage(image, wrapperArray, wrappers))
    )
      continue;
    let agrees = true;
    for (let row = 0; row < tableCount && agrees; row++) {
      if (row % BATCH === 0) yield;
      const at = table + BigInt(row * layout.stride);
      const spec = i32(at);
      const slot = i32(at + 4n);
      const invoker = i32(at + 8n);
      agrees =
        spec !== null &&
        slot !== null &&
        invoker !== null &&
        spec >= 0 &&
        spec < specsCount &&
        slot >= 0 &&
        slot < pointersCount &&
        invoker >= -1 &&
        invoker < invokers;
    }
    if (agrees)
      candidates.push({
        field: start + 16n,
        pointers,
        pointersCount,
        stride: layout.stride,
      });
  }
  if (candidates.length === 0)
    throw new Il2cppBinaryFormatFailure(
      "generic-method-registration-not-found",
      `no CodeRegistration layout before 0x${modulesField.toString(16)} bounds the ${tableCount} genericMethodTable rows`,
    );
  if (candidates.length > 1)
    throw new Il2cppBinaryFormatFailure(
      "ambiguous-generic-method-registration",
      `${candidates.length} CodeRegistration layouts bound the ${tableCount} genericMethodTable rows`,
    );
  const chosen = candidates[0]!;
  const specTable = specs;
  const rowAt = (row: number) => table + BigInt(row * chosen.stride);
  const specRows = new Map<number, number[]>();
  for (let row = 0; row < tableCount; row++) {
    if (row % BATCH === 0) yield;
    const spec = i32(rowAt(row))!;
    appendToMapList(specRows, spec, row);
  }
  const issues: Il2cppGenericMethodIssue[] = [];
  const issue = (row: number, address: bigint, message: string) => {
    const entry = { row, address: hex(address), message };
    options.onRow?.(entry);
    issues.push(entry);
  };
  const instance = (index: number): bigint | null | undefined => {
    if (index === -1) return null;
    if (index < 0 || index >= genericInstsCount) return undefined;
    return word(genericInsts + BigInt(index * 8)) ?? undefined;
  };
  const methodSpecName = createMethodSpecNamer(
    image,
    metadata,
    facts,
    version,
    options.beforeText,
    options.maxNativeTypeTextBytes,
  );
  const argumentMismatch = (
    kind: "type" | "method",
    owner: number,
    container: number | undefined,
    instance: bigint | null,
  ) => {
    if (instance === null || container === undefined) return null;
    const given = readUInt32(image, instance);
    const declared =
      container === -1 ? 0 : facts.genericContainer(container)?.count;
    if (typeof given !== "number" || given === declared) return null;
    return declared === undefined
      ? `gives ${kind} ${owner} ${given} generic arguments, but its generic container ${container} is out of range`
      : `gives ${kind} ${owner} ${given} generic arguments, but it declares ${declared}`;
  };
  const unknown = { state: "unknown", address: null, rva: null } as const;
  const entryAt = (base: bigint, index: number, size: number) => {
    if (index < 0) return null;
    const address = base + BigInt(index * size);
    return address + BigInt(size) - 1n > MAX_ADDRESS ? null : address;
  };
  function* resolve(row: number): Generator<void, Il2cppGenericMethodInstance> {
    const at = rowAt(row);
    const spec = i32(at)!;
    const slot = i32(at + 4n)!;
    const shared = specRows.get(spec)!;
    const specAt = entryAt(specTable, spec, 12);
    const method = specAt === null ? null : i32(specAt);
    const classIndex = specAt === null ? null : i32(specAt + 4n);
    const methodIndex = specAt === null ? null : i32(specAt + 8n);
    if (shared.length > 1) {
      issue(
        row,
        at,
        `method spec ${spec} is shared by ${shared.length} genericMethodTable rows, including row ${shared[0] === row ? shared[1] : shared[0]}`,
      );
      return {
        method_spec: spec,
        method,
        name: null,
        ...unknown,
      };
    }
    const base = { method_spec: spec, method };
    let name: string | null = null;
    if (specAt === null)
      issue(
        row,
        at,
        `method spec ${spec} lies outside the 64-bit address space from methodSpecs at 0x${specTable.toString(16)}`,
      );
    else if (method === null || classIndex === null || methodIndex === null)
      issue(row, specAt, `method spec ${spec} is not file backed`);
    else if (method < 0 || method >= metadata.methods.length)
      issue(
        row,
        specAt,
        `method spec ${spec} names method ${method} outside the ${metadata.methods.length} metadata methods`,
      );
    else {
      const classInstance = instance(classIndex);
      const methodInstance = instance(methodIndex);
      if (classInstance === undefined || methodInstance === undefined)
        issue(
          row,
          specAt,
          `method spec ${spec} names generic instances ${classIndex} and ${methodIndex}, outside the ${genericInstsCount} readable genericInsts`,
        );
      else {
        const owner = metadata.methods[method]!.declaring_type;
        const mismatch =
          argumentMismatch(
            "type",
            owner,
            facts.typeGenericContainer(owner),
            classInstance,
          ) ??
          argumentMismatch(
            "method",
            method,
            facts.methodGenericContainer(method),
            methodInstance,
          );
        if (mismatch !== null)
          issue(row, specAt, `method spec ${spec} ${mismatch}`);
        else
          try {
            name = yield* methodSpecName(method, classInstance, methodInstance);
          } catch (cause) {
            if (
              !(cause instanceof Il2cppBinaryFormatFailure) ||
              cause.kind === "limit"
            )
              throw cause;
            issue(row, specAt, cause.message);
          }
      }
    }
    if (name === null) return { ...base, name, ...unknown };
    const named = { ...base, name };
    const slotAt = entryAt(chosen.pointers, slot, 8);
    if (slotAt === null) {
      issue(
        row,
        at + 4n,
        `genericMethodPointers slot ${slot} lies outside the 64-bit address space from genericMethodPointers at 0x${chosen.pointers.toString(16)}`,
      );
      return { ...named, ...unknown };
    }
    const pointer = readSlot(image, slotAt);
    if (pointer === null) {
      issue(
        row,
        slotAt,
        `genericMethodPointers slot ${slot} is not file mapped`,
      );
      return { ...named, ...unknown };
    }
    if (pointer === "unknown" || pointer === "imported") {
      issue(
        row,
        slotAt,
        `genericMethodPointers slot ${slot} has an unresolved relocation`,
      );
      return { ...named, ...unknown };
    }
    if (pointer === 0n)
      return { ...named, state: "no-body", address: null, rva: null };
    if (pointer < image.imageBase || !isExecutable(image, pointer)) {
      issue(
        row,
        slotAt,
        `genericMethodPointers slot ${slot} points outside unambiguous executable file data at 0x${pointer.toString(16)}`,
      );
      return { ...named, ...unknown };
    }
    return {
      ...named,
      state: "code",
      address: hex(pointer),
      rva: hex(pointer - image.imageBase),
    };
  }
  const instances: Il2cppGenericMethodInstance[] = [];
  for (let row = 0; row < tableCount; row++) {
    if (row % BATCH === 0) yield;
    const resolved = yield* resolve(row);
    options.onRow?.(resolved);
    instances.push(resolved);
  }
  return {
    generic_method_pointers_field: chosen.field,
    generic_method_pointers_count: chosen.pointersCount,
    generic_method_table: table,
    generic_method_table_count: tableCount,
    generic_method_table_stride: chosen.stride,
    method_specs_count: specsCount,
    generic_insts_count: genericInstsCount,
    instances,
    issues,
  };
}
