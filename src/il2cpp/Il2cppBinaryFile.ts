import type { Il2cppMethodAddress } from "../domain/il2cpp/il2cppMetadata.js";
import { Il2cppBinaryFormatFailure } from "./Il2cppBinaryFormat.js";
import {
  openImageSteps,
  readSlot,
  isExecutable,
  readIl2cppBinaryContainerCooperative,
  type NativeImage,
} from "./Il2cppBinaryImage.js";
import {
  findModules,
  findCodeRegistration,
  findMetadataRegistration,
} from "./Il2cppBinaryRegistration.js";
import { createTypeNamer } from "./Il2cppBinaryTypes.js";
import {
  genericMethodLayouts,
  linkGenericMethodsSteps,
  type Il2cppGenericMethodLink,
} from "./Il2cppBinaryGenerics.js";
import type {
  Il2cppMetadataDecoded,
  Il2cppMetadataLinkFacts,
  Il2cppMetadataReadOptions,
} from "./Il2cppMetadataFile.js";
export interface Il2cppCodeGenModule {
  readonly image: number;
  readonly address: bigint;
  readonly method_pointer_count: number;
  readonly method_pointers: bigint;
}

type Il2cppMethodCode = bigint | "no-body" | "unknown";

export interface Il2cppBinaryLink {
  readonly format: "elf" | "macho" | "pe";
  readonly architecture: string;
  readonly image_base: bigint;
  readonly code_gen_modules_field: bigint | null;
  readonly code_gen_modules_array: bigint;
  readonly code_gen_modules: readonly Il2cppCodeGenModule[];
  readonly method_addresses: Il2cppMethodAddress[];
  readonly types_field: bigint | null;
  readonly types_count: number;
  readonly return_types: Il2cppTypeReference[];
  readonly field_types: Il2cppTypeReference[];
  readonly parameter_types: Il2cppTypeReference[];
  readonly generic_methods: Il2cppGenericMethodLink | null;
}

export type Il2cppTypeReference = {
  readonly type: number;
  readonly name: string | null;
};

export type Il2cppBinaryReadOptions = Pick<
  Il2cppMetadataReadOptions,
  "beforeText" | "onRow"
> & {
  readonly genericInstances?: boolean;
  readonly maxStructureBytes?: number;
  readonly maxNativeIndexBytes?: number;
  readonly maxNativeTypeTextBytes?: number;
  readonly maxNativeCandidates?: number;
  readonly maxModuleArrayCandidates?: number;
};

const assertGenericLinkLayout = (
  metadata: Il2cppMetadataDecoded,
  options: Il2cppBinaryReadOptions,
): void => {
  if (options.genericInstances === true)
    genericMethodLayouts(metadata.metadata_version);
};

export function* linkIl2cppBinarySteps(
  bytes: Buffer,
  metadata: Il2cppMetadataDecoded,
  facts: Il2cppMetadataLinkFacts,
  options: Il2cppBinaryReadOptions = {},
): Generator<void, Il2cppBinaryLink> {
  assertGenericLinkLayout(metadata, options);
  yield;
  return yield* linkImageSteps(
    openImageSteps(
      bytes,
      undefined,
      options.maxNativeIndexBytes,
      options.maxStructureBytes,
      options.maxNativeCandidates,
    ),
    metadata,
    facts,
    options,
  );
}

export const linkIl2cppBinaryCooperative = async (
  bytes: Buffer,
  metadata: Il2cppMetadataDecoded,
  facts: Il2cppMetadataLinkFacts,
  options: Il2cppBinaryReadOptions,
  pause: () => Promise<void>,
): Promise<Il2cppBinaryLink> => {
  assertGenericLinkLayout(metadata, options);
  await pause();
  const container = await readIl2cppBinaryContainerCooperative(
    bytes,
    pause,
    options.maxStructureBytes,
  );
  const steps = linkImageSteps(
    openImageSteps(
      bytes,
      container,
      options.maxNativeIndexBytes,
      options.maxStructureBytes,
      options.maxNativeCandidates,
    ),
    metadata,
    facts,
    options,
  );
  let step = steps.next();
  while (!step.done) {
    await pause();
    step = steps.next();
  }
  return step.value;
};

function* linkImageSteps(
  opening: Generator<void, NativeImage>,
  metadata: Il2cppMetadataDecoded,
  facts: Il2cppMetadataLinkFacts,
  options: Il2cppBinaryReadOptions,
): Generator<void, Il2cppBinaryLink> {
  const image = yield* opening;
  const version = metadata.metadata_version;
  const modules = yield* findModules(
    image,
    metadata,
    options.maxNativeCandidates,
  );
  const registration_ = yield* findCodeRegistration(
    image,
    modules,
    options.maxModuleArrayCandidates,
    options.maxNativeCandidates,
  );
  const methodImage = new Int32Array(metadata.methods.length).fill(-1);
  for (const [index, entry] of metadata.images.entries())
    for (let offset = 0; offset < entry.type_count; offset++) {
      const type = metadata.types[entry.type_start + offset]!;
      if (offset % LINK_BATCH === 0) yield;
      for (let method = 0; method < type.method_count; method++) {
        if (method % LINK_BATCH === 0) yield;
        methodImage[type.method_start + method] = index;
      }
    }
  yield;
  const methodAddress = (index: number): Il2cppMethodCode => {
    const owner = methodImage[index]!;
    if (owner === -1) return "unknown";
    const module = modules[owner]!;
    const token = facts.methodTokens[index]!;
    const row = token & 0xffffff;
    if (row > module.method_pointer_count)
      throw new Il2cppBinaryFormatFailure(
        "invalid-method-token",
        `method ${index} token 0x${token.toString(16)} is outside module ${metadata.images[owner]!.name}'s ${module.method_pointer_count} method pointers`,
      );
    const address = readSlot(
      image,
      module.method_pointers + BigInt((row - 1) * 8),
    );
    if (address === null || address === undefined)
      throw new Il2cppBinaryFormatFailure(
        "invalid-method-pointer",
        `module ${metadata.images[owner]!.name} method pointer ${row - 1} is not file mapped`,
      );
    if (address === "unknown" || address === "imported") return "unknown";
    if (address === 0n) return "no-body";
    if (!isExecutable(image, address))
      throw new Il2cppBinaryFormatFailure(
        "invalid-method-pointer",
        `method ${index} points outside unambiguous executable file data at 0x${address.toString(16)}`,
      );
    return address;
  };
  const method_addresses: Il2cppMethodAddress[] = [];
  for (let index = 0; index < metadata.methods.length; index++) {
    if (index % LINK_BATCH === 0) yield;
    const code = methodAddress(index);
    if (typeof code === "bigint" && code < image.imageBase)
      throw new Il2cppBinaryFormatFailure(
        "invalid-method-pointer",
        "method address precedes the link image base",
      );
    const row: Il2cppMethodAddress =
      typeof code === "bigint"
        ? {
            state: "code",
            address: `0x${code.toString(16)}`,
            rva: `0x${(code - image.imageBase).toString(16)}`,
          }
        : { state: code, address: null, rva: null };
    options.onRow?.(row);
    method_addresses.push(row);
  }
  const registration = yield* findMetadataRegistration(
    image,
    metadata.types.length,
    yield* referencedTypeCount(facts),
  );
  let return_types: Il2cppTypeReference[];
  let field_types: Il2cppTypeReference[];
  let parameter_types: Il2cppTypeReference[];
  {
    const typeName = createTypeNamer(
      image,
      metadata,
      facts,
      version,
      options.beforeText,
      options.maxNativeTypeTextBytes,
    );
    function* reference(type: number): Generator<void, Il2cppTypeReference> {
      if (type === -1) return { type, name: null };
      if (type < 0 || type >= registration.count)
        throw new Il2cppBinaryFormatFailure(
          "invalid-type",
          `type index ${type} is outside the ${registration.count} binary types`,
        );
      if (version === 27) return { type, name: null };
      const address = readSlot(image, registration.types + BigInt(type * 8));
      if (address === "unknown" || address === "imported")
        return { type, name: null };
      if (address === null)
        throw new Il2cppBinaryFormatFailure(
          "invalid-type",
          `type ${type} has no mapped type-table slot`,
        );
      if (address === 0n)
        throw new Il2cppBinaryFormatFailure(
          "invalid-type",
          `type ${type} has no Il2CppType record`,
        );
      return { type, name: yield* typeName(address, 0) };
    }
    function* column(types: Int32Array) {
      const rows: Il2cppTypeReference[] = [];
      for (let index = 0; index < types.length; index++) {
        if (index % LINK_BATCH === 0) yield;
        const row = yield* reference(types[index]!);
        options.onRow?.(row);
        rows.push(row);
      }
      return rows;
    }
    return_types = yield* column(facts.returnTypes);
    field_types = yield* column(facts.fieldTypes);
    parameter_types = yield* column(facts.parameterTypes);
  }
  const generic_methods =
    options.genericInstances === true
      ? yield* linkGenericMethodsSteps(
          image,
          metadata,
          facts,
          registration_.field,
          registration.field === null ? null : registration.field - 48n,
          options,
        )
      : null;
  return {
    format: image.container.format,
    architecture: image.container.architecture,
    image_base: image.imageBase,
    code_gen_modules_field: registration_.field,
    code_gen_modules_array: registration_.array,
    code_gen_modules: modules,
    method_addresses,
    types_field: registration.field,
    types_count: registration.count,
    return_types,
    field_types,
    parameter_types,
    generic_methods,
  };
}

function* referencedTypeCount(
  facts: Il2cppMetadataLinkFacts,
): Generator<void, number> {
  let count = 0;
  for (const types of [
    facts.returnTypes,
    facts.fieldTypes,
    facts.parameterTypes,
  ])
    for (let index = 0; index < types.length; index++) {
      if (index % LINK_BATCH === 0) yield;
      count = Math.max(count, types[index]! + 1);
    }
  return count;
}

const LINK_BATCH = 256;
