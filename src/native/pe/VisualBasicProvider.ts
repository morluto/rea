import {
  maxFileBytesReadBudget,
  PE_FILE_CEILING_BYTES,
} from "../../domain/artifactReadBudget.js";
import {
  artifactFileCeilingConstraint,
  artifactFilePrimaryFacts,
  artifactParseFailure,
  artifactReadBudgetConstraint,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  closeArtifactScope,
  projectStableArtifactFailure,
  withStableArtifactHandle,
} from "../../resources/index.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import { VISUAL_BASIC_PROVIDER } from "../../domain/investigationProviders.js";
import { isParseLimit } from "../../domain/parseFailureAnalysisError.js";
import { MAX_INSPECT_PE_FILE_BYTES } from "../../domain/native/peResources.js";
import { err, ok } from "../../domain/result.js";
import { readPeImageFromReader } from "../../domain/native/peImage.js";
import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import {
  BinaryFormatFailure,
  BinaryReader,
  BinaryMappingFailure,
  BinaryResourceFailure,
  createFileMappingIndex,
  imageFileMappings,
  isBinaryStringReadLimit,
  type FileMappingIndex,
} from "../../domain/binaryContainer.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { peImageBaseHex } from "../../domain/native/peAddressSpace.js";
import {
  inspectPeImportsInputSchema,
  PE_IMPORT_BUDGETS,
} from "../../domain/native/peImports.js";
import {
  ansiText,
  classifyVisualBasic,
  decodeControlInfo,
  decodeGuiTableEntry,
  decodeObjectInfo,
  decodeObjectTable,
  decodeOptionalObjectInfo,
  decodeProcDscInfo,
  decodeProjectInfo,
  decodePublicObjectDescriptor,
  decodeVbHeader,
  fixedAnsiText,
  formatGuid,
  hasOptionalObjectInfo,
  isNullVbPointer,
  readImportJump,
  readPcodeStubDescriptor,
  readVbEntryStub,
  VB_CONTROL_INFO_BYTES,
  VB_ENTRY_STUB_BYTES,
  VB_GUI_TABLE_ENTRY_BYTES,
  VB_HEADER_BYTES,
  VB_HEADER_MAGIC,
  VB_IMPORT_JUMP_BYTES,
  VB_NAME_MAX_BYTES,
  VB_OBJECT_INFO_BYTES,
  VB_OBJECT_TABLE_BYTES,
  VB_OPTIONAL_OBJECT_INFO_BYTES,
  VB_PCODE_STUB_PROBE_BYTES,
  VB_PROC_DSC_INFO_BYTES,
  VB_PROJECT_INFO_BYTES,
  VB_PROJECT_INFO_READ_BYTES,
  VB_PUBLIC_OBJECT_DESCRIPTOR_BYTES,
  VB_RUNTIME_DLLS,
  VB_RUNTIME_ENTRY,
  VB_RUNTIME_ENTRY_ORDINALS,
  isVbIdentifier,
  visualBasicObjectKind,
  type InspectVisualBasicInput,
  type VisualBasicAnsiString,
  type VisualBasicControl,
  type VisualBasicEntry,
  type VisualBasicGuiEntry,
  type VisualBasicIssue,
  type VisualBasicMethod,
  type VisualBasicObject,
  type VisualBasicReport,
} from "../../domain/native/visualBasic.js";
import { parsePeImportsFromHandle } from "./PeImportParser.js";

const OPERATION = "inspect_visual_basic";
const HEADER_PREFIX_BYTES = 4096;
const VA_SPACE = 0x1_0000_0000;
const RUNTIME_DLLS: ReadonlySet<string> = new Set(VB_RUNTIME_DLLS);

const LIMITATIONS = [
  "A VB5/VB6 EXE is recognized from its entry stub (push VBHeader; call ThunRTMain). ActiveX DLLs and OCX controls, which reach the header through their exports, are not read.",
  "Structure layouts follow what MSVBVM60 reads; the format is undocumented. A pointer that does not map to file-backed bytes, or a structure whose back-pointer does not match, is reported in issues and its contents stay unknown.",
  "Confirmed VB6 P-code methods are located (descriptor and P-code range) but not disassembled or decompiled. VB5 method discovery is not decoded; metadata remains available with partial coverage. Native method bodies are not located; compilation follows ProjectInfo lpNativeCode.",
  "Control types are reported as the type GUID the control names; form property data is located but not decoded. ANSI names that leave ASCII are kept as hex because the code page is unknown. The executable is not run.",
] as const;

type Place = { readonly rva: number; readonly offset: number };
type Read = Place & { readonly bytes: Buffer };
type Miss = Pick<VisualBasicIssue, "reason" | "message">;

/** Portable VB5/VB6 header and object-table reader that never runs the image. */
export class VisualBasicProvider {
  readonly identity = VISUAL_BASIC_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      VISUAL_BASIC_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectVisualBasicInput, options?: ExecutionOptions) {
    let completed: VisualBasicReport | undefined;
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return ok(
        await this.#resources.run(async () =>
          withStableArtifactHandle<VisualBasicReport>(
            input.path,
            PE_FILE_CEILING_BYTES,
            {
              readBudget: maxFileBytesReadBudget(
                input.max_file_bytes,
                MAX_INSPECT_PE_FILE_BYTES,
              ),
              retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
              signal: options?.signal,
              resourceScope: this.#resources,
              onIdentity: (identity) => {
                observed = identity;
              },
              onVerifiedResult: (value) => {
                completed = value;
              },
            },
            async (handle) => {
              try {
                const report = await inspectImage(
                  handle,
                  {
                    path: input.path,
                    sha256: handle.sha256,
                    bytes: handle.size,
                  },
                  input,
                  options?.signal,
                );
                // The service checks the report once at its boundary.
                return report;
              } catch (cause) {
                if (
                  isParseLimit(cause, "pe") &&
                  !Object.is(cause, options?.signal?.reason)
                )
                  throw cause;
                throw artifactParseFailure(cause, options?.signal);
              }
            },
          ),
        ),
      );
    } catch (cause) {
      return err(visualBasicFailure(cause, input, observed, completed));
    }
  }
}

/** Address translation and bounded reads over one admitted PE32 image. */
class VbImage {
  constructor(
    readonly source: PrefixedByteSource,
    readonly base: number,
    readonly index: FileMappingIndex,
  ) {}

  /** RVA and file offset of `size` file-backed bytes at `va`, or why not. */
  place(va: number, size: number): Place | Miss {
    const rva = va - this.base;
    if (va < this.base || rva + size > VA_SPACE)
      return {
        reason: "unmapped",
        message: `0x${va.toString(16)} lies outside the image's 32-bit address space`,
      };
    try {
      const offset = this.index.tryOffset(BigInt(va), size);
      return offset === undefined
        ? {
            reason: "unmapped",
            message: `${String(size)} bytes at 0x${va.toString(16)} are not file-backed`,
          }
        : { rva, offset };
    } catch (cause) {
      if (cause instanceof BinaryMappingFailure)
        return {
          reason:
            cause.reason === "ambiguous" ? "ambiguous_mapping" : "unmapped",
          message: cause.message,
        };
      throw cause;
    }
  }

  async read(va: number, size: number): Promise<Read | Miss> {
    const place = this.place(va, size);
    if (!("rva" in place)) return place;
    return {
      ...place,
      bytes: await this.source.readRange(place.offset, size),
    };
  }

  /** The bytes of a NUL-terminated name within the fixed name allowance. */
  async cstring(va: number): Promise<Read | Miss> {
    const place = this.place(va, 1);
    if (!("rva" in place)) return place;
    try {
      const bytes = await this.index.readCStringFromReader(
        (offset, maximum) =>
          this.source.readRange(
            offset,
            Math.min(maximum, this.source.size - offset),
          ),
        BigInt(va),
        VB_NAME_MAX_BYTES,
      );
      return { ...place, bytes };
    } catch (cause) {
      if (isBinaryStringReadLimit(cause))
        return {
          reason: "unterminated",
          message: `No NUL within ${String(VB_NAME_MAX_BYTES)} bytes`,
        };
      if (cause instanceof BinaryMappingFailure)
        return {
          reason:
            cause.reason === "ambiguous" ? "ambiguous_mapping" : "unmapped",
          message: cause.message,
        };
      throw cause;
    }
  }

  async name(va: number): Promise<VisualBasicAnsiString | Miss> {
    const read = await this.cstring(va);
    return isMiss(read) ? read : ansiString(read);
  }

  async u32(va: number): Promise<number | Miss> {
    const read = await this.read(va, 4);
    return "bytes" in read
      ? new BinaryReader(read.bytes, true, "pe").u32(0)
      : read;
  }
}

const ansiString = (read: Read): VisualBasicAnsiString => ({
  rva: read.rva,
  offset: read.offset,
  ...ansiText(read.bytes),
});

const isMiss = (value: unknown): value is Miss =>
  typeof value === "object" && value !== null && "reason" in value;

const wrap32 = (value: number) => ((value % VA_SPACE) + VA_SPACE) % VA_SPACE;

/** Decoding state: issues, per-call allowances and what they stopped. */
class Decode {
  readonly issues: VisualBasicIssue[] = [];
  stop: VisualBasicReport["coverage"]["stop_reason"] = null;
  objects = 0;
  controls = 0;
  methods = 0;

  constructor(
    readonly input: InspectVisualBasicInput,
    readonly signal: AbortSignal | undefined,
  ) {}

  issue(structure: string, index: number | null, va: number, miss: Miss) {
    this.issues.push({ structure, index, va: hex(va), ...miss });
  }

  /** Spend one unit of `allowance`; false (and the stop reason) once it is exhausted. */
  admit(allowance: "controls" | "methods"): boolean {
    this.signal?.throwIfAborted();
    const maximum =
      allowance === "controls"
        ? this.input.max_controls
        : this.input.max_methods;
    if (this[allowance] >= maximum) {
      this.stop ??= allowance === "controls" ? "max_controls" : "max_methods";
      return false;
    }
    this[allowance] += 1;
    return true;
  }
}

const hex = (va: number) => `0x${va.toString(16)}`;

const nullTable = (count: number, records: string): Miss => ({
  reason: "null_table",
  message: `${String(count)} ${records} are declared but the table pointer is null`,
});

const inspectImage = async (
  source: PrefixedByteSource,
  artifact: VisualBasicReport["artifact"],
  input: InspectVisualBasicInput,
  signal: AbortSignal | undefined,
): Promise<VisualBasicReport> => {
  signal?.throwIfAborted();
  const image = await readPeImageFromReader(source);
  const architecture = binaryMetadataArchitecture(image.architecture) ?? null;
  const state = new Decode(input, signal);
  const empty = {
    artifact,
    format: "pe" as const,
    architecture,
    image_base: peImageBaseHex(image.image_base),
    entry: null,
    runtime: null,
    header: null,
    project: null,
    object_table: null,
    objects: [],
    gui_table: [],
  };
  if (architecture !== "x86" || image.bits !== 32) return finish(empty, state);
  const vb = new VbImage(
    source,
    Number(image.image_base),
    createFileMappingIndex(imageFileMappings(image), image.zero_fills),
  );
  // AddressOfEntryPoint sits at the same optional-header offset in PE32 and PE32+.
  const entryRva = new BinaryReader(
    await source.readRange(image.pe_optional_header_file_offset + 16, 4),
    true,
    "pe",
  ).u32(0);
  // An image without an entry point (a DLL without DllMain) stores 0.
  if (entryRva === 0) return finish(empty, state);
  const stubRead = await vb.read(vb.base + entryRva, VB_ENTRY_STUB_BYTES);
  // Entry bytes that could not be read were not checked for the stub.
  if (isMiss(stubRead)) {
    state.issue("entry", null, vb.base + entryRva, stubRead);
    return finish(empty, state);
  }
  const stub = readVbEntryStub(stubRead.bytes);
  if (stub === undefined) return finish(empty, state);
  const headerRead = await vb.read(stub.headerVa, VB_HEADER_BYTES);
  const entry: VisualBasicEntry = {
    rva: stubRead.rva,
    offset: stubRead.offset,
    header_va: hex(stub.headerVa),
    header_magic_hex: isMiss(headerRead)
      ? null
      : headerRead.bytes.subarray(0, 4).toString("hex"),
    call_target_rva: wrap32(
      entryRva + VB_ENTRY_STUB_BYTES + stub.callDisplacement,
    ),
  };
  // An unmapped header is the verdict's header_unmapped; an ambiguous one keeps its reason here.
  if (isMiss(headerRead) && headerRead.reason === "ambiguous_mapping")
    state.issue("vb_header", null, stub.headerVa, headerRead);
  const runtime = await resolveRuntime(source, artifact, vb, entry, state);
  if (
    isMiss(headerRead) ||
    !headerRead.bytes.subarray(0, 4).equals(VB_HEADER_MAGIC)
  )
    return finish({ ...empty, entry, runtime }, state);

  const fields = decodeVbHeader(headerRead.bytes);
  const headerString = (field: string, relative: number) =>
    relative === 0
      ? Promise.resolve(null)
      : readName(vb, state, field, null, wrap32(stub.headerVa + relative));
  const header: NonNullable<VisualBasicReport["header"]> = {
    place: { rva: headerRead.rva, offset: headerRead.offset },
    runtime_build: fields.runtimeBuild,
    runtime_revision: fields.runtimeRevision,
    lang_dll: fixedAnsiText(fields.langDll),
    sec_lang_dll: fixedAnsiText(fields.secLangDll),
    lcid: fields.lcid,
    sec_lcid: fields.secLcid,
    sub_main_va: fields.subMain === 0 ? null : hex(fields.subMain),
    thread_flags: fields.threadFlags,
    thread_count: fields.threadCount,
    form_count: fields.formCount,
    external_count: fields.externalCount,
    thunk_count: fields.thunkCount,
    project_description: await headerString(
      "project_description",
      fields.description,
    ),
    project_exe_name: await headerString("project_exe_name", fields.exeName),
    project_help_file: await headerString("project_help_file", fields.helpFile),
    project_name: await headerString("project_name", fields.projectName),
  };
  const gui_table = await readGuiTable(vb, state, fields);
  const projectRead = await readStructure(
    vb,
    state,
    "project_info",
    null,
    fields.projectInfo,
    VB_PROJECT_INFO_BYTES,
    VB_PROJECT_INFO_READ_BYTES,
  );
  const decoded = { ...empty, entry, runtime, header, gui_table };
  if (projectRead === undefined) return finish(decoded, state);
  const projectFields = decodeProjectInfo(projectRead.bytes);
  const project: NonNullable<VisualBasicReport["project"]> = {
    place: { rva: projectRead.rva, offset: projectRead.offset },
    version: projectFields.version,
    code_start_va: hex(projectFields.codeStart),
    code_end_va: hex(projectFields.codeEnd),
    data_size: projectFields.dataSize,
    native_code_va:
      projectFields.nativeCode === 0 ? null : hex(projectFields.nativeCode),
  };
  const pcode = projectFields.nativeCode === 0;
  const readPcode = pcode && runtime?.dll.toUpperCase() === "MSVBVM60.DLL";
  if (pcode && !readPcode) {
    state.issue("project.p_code", null, projectFields.objectTable, {
      reason: "unsupported_layout",
      message:
        "P-code method discovery is supported for a confirmed VB6 runtime only; VB5 runtime-filled method pointers are not static method tables.",
    });
  }
  const tableRead = await readStructure(
    vb,
    state,
    "object_table",
    null,
    projectFields.objectTable,
    VB_OBJECT_TABLE_BYTES,
  );
  if (tableRead === undefined) return finish({ ...decoded, project }, state);
  const table = decodeObjectTable(tableRead.bytes);
  const object_table: NonNullable<VisualBasicReport["object_table"]> = {
    place: { rva: tableRead.rva, offset: tableRead.offset },
    total_objects: table.totalObjects,
    compiled_objects: table.compiledObjects,
    objects_in_use: table.objectsInUse,
    project_name: await readName(
      vb,
      state,
      "object_table.project_name",
      null,
      table.projectName,
    ),
  };
  const objects: VisualBasicObject[] = [];
  const admitted = Math.min(table.totalObjects, input.max_objects);
  if (table.totalObjects > input.max_objects) state.stop ??= "max_objects";
  for (let index = 0; index < admitted; index += 1) {
    signal?.throwIfAborted();
    state.objects += 1;
    const object = await readObject(
      vb,
      state,
      index,
      wrap32(table.objectArray + index * VB_PUBLIC_OBJECT_DESCRIPTOR_BYTES),
      readPcode,
    );
    if (object !== undefined) objects.push(object);
  }
  return finish({ ...decoded, project, object_table, objects }, state);
};

/**
 * The runtime import the entry stub's call reaches through a
 * `jmp [IAT]` thunk, read from the shared import parser's table.
 */
const resolveRuntime = async (
  source: PrefixedByteSource,
  artifact: VisualBasicReport["artifact"],
  vb: VbImage,
  entry: VisualBasicEntry,
  state: Decode,
): Promise<VisualBasicReport["runtime"]> => {
  const thunkVa = vb.base + entry.call_target_rva;
  const thunk = await vb.read(thunkVa, VB_IMPORT_JUMP_BYTES);
  if (isMiss(thunk)) {
    state.issue("entry.call_target", null, thunkVa, thunk);
    return null;
  }
  const slot = readImportJump(thunk.bytes);
  if (slot === undefined || slot < vb.base) return null;
  const iatRva = slot - vb.base;
  // The import table names the slot through FirstThunk; that is not proof the
  // slot exists in the image, so an unmapped one leaves the call unresolved.
  const slotPlace = vb.place(slot, 4);
  if (isMiss(slotPlace)) {
    state.issue("imports", null, slot, slotPlace);
    return null;
  }
  let imports;
  try {
    // The shared parser's ceilings, not its per-call defaults: this call's
    // reads are already bounded by max_file_bytes.
    imports = await parsePeImportsFromHandle(
      source,
      artifact,
      inspectPeImportsInputSchema.parse({
        path: artifact.path,
        max_dlls: PE_IMPORT_BUDGETS.max_dlls.maximum,
        max_functions: PE_IMPORT_BUDGETS.max_functions.maximum,
        max_text_bytes: PE_IMPORT_BUDGETS.max_text_bytes.maximum,
      }),
      state.signal,
    );
  } catch (cause) {
    // The call stays unresolved, and why is kept with the IAT slot it jumps through.
    if (
      cause instanceof BinaryFormatFailure ||
      cause instanceof BinaryMappingFailure ||
      cause instanceof BinaryResourceFailure ||
      isBinaryStringReadLimit(cause)
    ) {
      state.issue("imports", null, slot, {
        reason: "imports_unreadable",
        message:
          cause instanceof BinaryResourceFailure
            ? `The import table exceeds the shared import reader's fixed ceiling: ${cause.message}`
            : `The import table could not be read: ${cause.message}`,
      });
      return null;
    }
    throw cause;
  }
  // Descriptors can share one import address table, so every import that
  // claims the slot is compared before the call is named.
  const claims = imports.imports.flatMap((dll) => {
    const name = dll.name?.toUpperCase() ?? null;
    const ordinal =
      name !== null && RUNTIME_DLLS.has(name)
        ? VB_RUNTIME_ENTRY_ORDINALS[name]
        : undefined;
    return dll.functions
      .filter((fn) => fn.iat_rva === iatRva)
      .map((fn) => ({
        dll,
        fn,
        name,
        entry:
          name !== null &&
          RUNTIME_DLLS.has(name) &&
          (fn.name === VB_RUNTIME_ENTRY ||
            (fn.name === null &&
              ordinal !== undefined &&
              fn.ordinal === ordinal)),
      }));
  });
  const runtime = claims.find(({ entry }) => entry);
  if (
    runtime !== undefined &&
    !claims.every(({ entry, name }) => entry && name === runtime.name)
  ) {
    state.issue("imports", null, slot, {
      reason: "conflicting_imports",
      message: `${claims.length.toString()} imports claim this slot and do not all name the same runtime entry, so the call's target is unknown`,
    });
    return null;
  }
  // The shared reader returns some failures instead of throwing them, and an
  // import it could not read may also claim this slot. So a partly read table
  // neither confirms the runtime nor rules it out.
  if (imports.issues.length > 0 || imports.coverage.status !== "complete") {
    state.issue("imports", null, slot, {
      reason: "imports_unreadable",
      message: `The import table was read only in part (${
        imports.issues.length > 0
          ? imports.issues.map((issue) => issue.message).join("; ")
          : (imports.coverage.reason ?? imports.coverage.status)
      }), so what the call through this slot imports is unknown`,
    });
    return null;
  }
  return runtime === undefined
    ? null
    : {
        dll: runtime.dll.name!,
        function: VB_RUNTIME_ENTRY,
        ordinal: runtime.fn.ordinal,
        iat_rva: iatRva,
      };
};

/**
 * A fixed structure whose `declared` bytes must be file-backed; only `read`
 * of them are returned. A pointer that does not validate is an issue.
 */
const readStructure = async (
  vb: VbImage,
  state: Decode,
  structure: string,
  index: number | null,
  va: number,
  declared: number,
  read = declared,
): Promise<Read | undefined> => {
  const place = vb.place(va, declared);
  if (isMiss(place)) {
    state.issue(structure, index, va, place);
    return undefined;
  }
  return {
    ...place,
    bytes: await vb.source.readRange(place.offset, read),
  };
};

/** A name behind a pointer; a null pointer is no name, an invalid one an issue. */
const readName = async (
  vb: VbImage,
  state: Decode,
  structure: string,
  index: number | null,
  va: number,
): Promise<VisualBasicAnsiString | null> => {
  if (isNullVbPointer(va)) return null;
  const value = await vb.name(va);
  if (!isMiss(value)) return value;
  state.issue(structure, index, va, value);
  return null;
};

const readObject = async (
  vb: VbImage,
  state: Decode,
  index: number,
  descriptorVa: number,
  pcode: boolean,
): Promise<VisualBasicObject | undefined> => {
  const descriptorRead = await readStructure(
    vb,
    state,
    "public_object_descriptor",
    index,
    descriptorVa,
    VB_PUBLIC_OBJECT_DESCRIPTOR_BYTES,
  );
  if (descriptorRead === undefined) return undefined;
  const descriptor = decodePublicObjectDescriptor(descriptorRead.bytes);
  const methodNames = await readMethodNames(vb, state, index, descriptor);
  const object: VisualBasicObject = {
    index,
    descriptor: { rva: descriptorRead.rva, offset: descriptorRead.offset },
    info: null,
    optional_info: null,
    name: await readName(vb, state, "object.name", index, descriptor.name),
    type_flags: descriptor.typeFlags,
    kind: visualBasicObjectKind(descriptor.typeFlags),
    method_name_count: descriptor.methodCount,
    method_names: methodNames.names,
    unresolved_method_name_slots: methodNames.unresolved,
    method_table_count: null,
    methods: [],
    event_count: null,
    control_count: null,
    controls: [],
  };
  const infoRead = await readStructure(
    vb,
    state,
    "object_info",
    index,
    descriptor.objectInfo,
    VB_OBJECT_INFO_BYTES,
  );
  if (infoRead === undefined) return object;
  const info = decodeObjectInfo(infoRead.bytes);
  if (info.publicObject !== descriptorVa) {
    state.issue("object_info", index, descriptor.objectInfo, {
      reason: "back_pointer_mismatch",
      message: `ObjectInfo lpPublicObject is ${hex(info.publicObject)}, not the descriptor at ${hex(descriptorVa)}`,
    });
    return object;
  }
  const withInfo: VisualBasicObject = {
    ...object,
    info: { rva: infoRead.rva, offset: infoRead.offset },
    method_table_count: info.methodCount,
    methods: pcode
      ? await readPcodeMethods(vb, state, index, descriptor.objectInfo, info)
      : [],
  };
  if (!hasOptionalObjectInfo(descriptor.typeFlags)) return withInfo;
  const optionalVa = wrap32(descriptor.objectInfo + VB_OBJECT_INFO_BYTES);
  const optionalRead = await readStructure(
    vb,
    state,
    "optional_object_info",
    index,
    optionalVa,
    VB_OPTIONAL_OBJECT_INFO_BYTES,
  );
  if (optionalRead === undefined) return withInfo;
  const optional = decodeOptionalObjectInfo(optionalRead.bytes);
  return {
    ...withInfo,
    optional_info: { rva: optionalRead.rva, offset: optionalRead.offset },
    event_count: optional.eventCount,
    control_count: optional.controlCount,
    controls: await readControls(vb, state, index, optional),
  };
};

/**
 * Method names by slot. Compilers leave other data in some slots, so a slot
 * names a method only when its pointer reaches a NUL-terminated VB
 * identifier; other nonzero slots are counted as unresolved.
 */
const readMethodNames = async (
  vb: VbImage,
  state: Decode,
  index: number,
  descriptor: ReturnType<typeof decodePublicObjectDescriptor>,
): Promise<{
  readonly names: (VisualBasicAnsiString | null)[];
  readonly unresolved: number;
}> => {
  const names: (VisualBasicAnsiString | null)[] = [];
  let unresolved = 0;
  if (descriptor.methodCount === 0) return { names, unresolved };
  if (isNullVbPointer(descriptor.methodNames)) {
    // Standard modules expose no interface, and VB6 emits no names table for
    // them (69 of 73 modules in the real executables checked).
    if (!hasOptionalObjectInfo(descriptor.typeFlags))
      return { names, unresolved };
    state.issue(
      "public_object_descriptor.method_names",
      index,
      descriptor.methodNames,
      nullTable(descriptor.methodCount, "method names"),
    );
    return { names, unresolved };
  }
  for (let slot = 0; slot < descriptor.methodCount; slot += 1) {
    if (!state.admit("methods")) break;
    const slotVa = wrap32(descriptor.methodNames + slot * 4);
    const pointer = await vb.u32(slotVa);
    if (isMiss(pointer)) {
      state.issue("object.method_names", index, slotVa, pointer);
      break;
    }
    if (pointer === 0) {
      names.push(null);
      continue;
    }
    const name = await vb.cstring(pointer);
    if (isMiss(name) || !isVbIdentifier(name.bytes)) {
      unresolved += 1;
      names.push(null);
    } else names.push(ansiString(name));
  }
  return { names, unresolved };
};

/**
 * Method table entries of a P-code build. An entry is P-code when it (or the
 * `mov edx` stub it points at) reaches a ProcDscInfo whose first field is
 * this object's ObjectInfo; the P-code stream ends at that descriptor.
 */
const readPcodeMethods = async (
  vb: VbImage,
  state: Decode,
  index: number,
  infoVa: number,
  info: ReturnType<typeof decodeObjectInfo>,
): Promise<VisualBasicMethod[]> => {
  // A table that aliases the constant pool holds no methods.
  if (info.methodCount === 0 || info.methods === info.constants) return [];
  if (isNullVbPointer(info.methods)) {
    state.issue(
      "object_info.methods",
      index,
      info.methods,
      nullTable(info.methodCount, "methods"),
    );
    return [];
  }
  const methods: VisualBasicMethod[] = [];
  for (let slot = 0; slot < info.methodCount; slot += 1) {
    if (!state.admit("methods")) break;
    const slotVa = wrap32(info.methods + slot * 4);
    const entry = await vb.u32(slotVa);
    if (isMiss(entry)) {
      state.issue("object_info.methods", index, slotVa, entry);
      break;
    }
    methods.push(await readPcodeMethod(vb, state, index, slot, infoVa, entry));
  }
  return methods;
};

const readPcodeMethod = async (
  vb: VbImage,
  state: Decode,
  index: number,
  slot: number,
  infoVa: number,
  entry: number,
): Promise<VisualBasicMethod> => {
  const none = {
    index: slot,
    descriptor: null,
    pcode: null,
    frame_bytes: null,
    argument_bytes: null,
  };
  if (isNullVbPointer(entry)) return { ...none, entry_va: null, code: "null" };
  const classified = (code: "not-p-code" | "unknown") => ({
    ...none,
    entry_va: hex(entry),
    code,
  });
  const entryPlace = vb.place(entry, 1);
  if (isMiss(entryPlace)) {
    state.issue("object_info.methods.entry", index, entry, entryPlace);
    return classified("unknown");
  }
  // The entry's first byte is file-backed, so its prefix is at least one byte.
  const probe = vb.index.prefix(BigInt(entry), VB_PCODE_STUB_PROBE_BYTES)!;
  const stubTarget = readPcodeStubDescriptor(
    await vb.source.readRange(probe.offset, probe.size),
  );
  const descriptorVa = stubTarget ?? entry;
  const descriptorRead = await vb.read(descriptorVa, VB_PROC_DSC_INFO_BYTES);
  if (isMiss(descriptorRead)) {
    state.issue("proc_dsc_info", index, descriptorVa, descriptorRead);
    return classified("unknown");
  }
  const descriptor = decodeProcDscInfo(descriptorRead.bytes);
  if (descriptor.objectInfo !== infoVa) return classified("not-p-code");
  // The stream ends at the descriptor. In a damaged image whose ImageBase is
  // zero it can claim to start below address zero, which no VA can name, so
  // the issue is anchored at the descriptor it was read from.
  const pcodeVa = descriptorVa - descriptor.pcodeBytes;
  const pcodePlace: Place | Miss =
    pcodeVa < 0
      ? {
          reason: "unmapped",
          message: `The ${String(descriptor.pcodeBytes)} P-code bytes before descriptor ${hex(descriptorVa)} would start below address zero`,
        }
      : vb.place(pcodeVa, descriptor.pcodeBytes);
  if (isMiss(pcodePlace))
    state.issue(
      "p_code",
      index,
      pcodeVa < 0 ? descriptorVa : pcodeVa,
      pcodePlace,
    );
  return {
    index: slot,
    entry_va: hex(entry),
    code: "p-code",
    descriptor: { rva: descriptorRead.rva, offset: descriptorRead.offset },
    pcode: isMiss(pcodePlace)
      ? null
      : { ...pcodePlace, bytes: descriptor.pcodeBytes },
    frame_bytes: descriptor.frameBytes,
    argument_bytes: descriptor.argumentBytes,
  };
};

const readControls = async (
  vb: VbImage,
  state: Decode,
  index: number,
  optional: ReturnType<typeof decodeOptionalObjectInfo>,
): Promise<VisualBasicControl[]> => {
  if (optional.controlCount === 0) return [];
  if (isNullVbPointer(optional.controls)) {
    state.issue(
      "optional_object_info.controls",
      index,
      optional.controls,
      nullTable(optional.controlCount, "controls"),
    );
    return [];
  }
  const controls: VisualBasicControl[] = [];
  for (let slot = 0; slot < optional.controlCount; slot += 1) {
    if (!state.admit("controls")) break;
    const recordVa = wrap32(optional.controls + slot * VB_CONTROL_INFO_BYTES);
    const record = await readStructure(
      vb,
      state,
      "control_info",
      index,
      recordVa,
      VB_CONTROL_INFO_BYTES,
    );
    if (record === undefined) break;
    const control = decodeControlInfo(record.bytes);
    controls.push({
      index: slot,
      place: { rva: record.rva, offset: record.offset },
      name: await readName(vb, state, "control.name", index, control.name),
      type_guid: await readGuid(vb, state, index, control.guid),
      control_id: control.controlId,
      event_handler_slots: control.eventHandlerSlots,
    });
  }
  return controls;
};

const readGuid = async (
  vb: VbImage,
  state: Decode,
  index: number,
  va: number,
): Promise<string | null> => {
  if (isNullVbPointer(va)) return null;
  const read = await vb.read(va, 16);
  if (!isMiss(read)) return formatGuid(read.bytes);
  state.issue("control.type_guid", index, va, read);
  return null;
};

/**
 * GUI table entries for the header's form count. An entry whose declared
 * size is not 0x50 leaves the stride unknown, so the table stops there.
 */
const readGuiTable = async (
  vb: VbImage,
  state: Decode,
  header: ReturnType<typeof decodeVbHeader>,
): Promise<VisualBasicGuiEntry[]> => {
  if (header.formCount === 0) return [];
  if (isNullVbPointer(header.guiTable)) {
    state.issue(
      "vb_header.gui_table",
      null,
      header.guiTable,
      nullTable(header.formCount, "forms"),
    );
    return [];
  }
  const entries: VisualBasicGuiEntry[] = [];
  for (let index = 0; index < header.formCount; index += 1) {
    state.signal?.throwIfAborted();
    const entryVa = wrap32(header.guiTable + index * VB_GUI_TABLE_ENTRY_BYTES);
    const read = await readStructure(
      vb,
      state,
      "gui_table",
      index,
      entryVa,
      VB_GUI_TABLE_ENTRY_BYTES,
    );
    if (read === undefined) break;
    const fields = decodeGuiTableEntry(read.bytes);
    if (fields.entryBytes !== VB_GUI_TABLE_ENTRY_BYTES) {
      state.issue("gui_table", index, entryVa, {
        reason: "size_mismatch",
        message: `GUI table entry declares ${String(fields.entryBytes)} bytes, not ${String(VB_GUI_TABLE_ENTRY_BYTES)}`,
      });
      break;
    }
    let formData: VisualBasicGuiEntry["form_data"] = null;
    if (!isNullVbPointer(fields.formData)) {
      const place = vb.place(fields.formData, fields.formDataBytes);
      if (isMiss(place))
        state.issue("gui_table.form_data", index, fields.formData, place);
      else formData = { ...place, bytes: fields.formDataBytes };
    }
    entries.push({
      index,
      place: { rva: read.rva, offset: read.offset },
      entry_bytes: fields.entryBytes,
      form_guid: formatGuid(fields.formGuid),
      object_type_raw: fields.objectTypeRaw,
      form_data: formData,
    });
  }
  return entries;
};

const finish = (
  report: Omit<
    VisualBasicReport,
    "verdict" | "compilation" | "issues" | "coverage" | "limitations"
  >,
  state: Decode,
): VisualBasicReport => ({
  ...report,
  verdict: classifyVisualBasic(report),
  compilation:
    report.project === null
      ? null
      : report.project.native_code_va === null
        ? "p-code"
        : "native",
  issues: state.issues,
  coverage: {
    status:
      state.stop !== null || state.issues.length > 0 ? "partial" : "complete",
    stop_reason: state.stop,
    declared_objects: report.object_table?.total_objects ?? 0,
    examined_objects: state.objects,
    examined_controls: state.controls,
    examined_methods: state.methods,
    issues: state.issues.length,
  },
  limitations: [...LIMITATIONS],
});

const visualBasicFailure = (
  cause: unknown,
  input: InspectVisualBasicInput,
  observed?: { readonly sha256: string; readonly bytes: number },
  completed?: VisualBasicReport,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const reportedLimitContext = {
    max_file_bytes: input.max_file_bytes,
    max_objects: input.max_objects,
    max_controls: input.max_controls,
    max_methods: input.max_methods,
  };
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: VISUAL_BASIC_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "PE executable",
      fallbackMessage: "Visual Basic inspection failed.",
      recognise: (failure, origin) => {
        const readBudget = artifactReadBudgetConstraint(
          OPERATION,
          failure,
          reportedLimitContext,
        );
        if (readBudget !== undefined) return readBudget;
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure &&
          failure.reason === "limit" &&
          failure.boundary === "file-size"
        )
          return artifactFileCeilingConstraint(
            OPERATION,
            failure,
            {
              name: "The PE whole-file ceiling (32-bit file offsets)",
              bytes: PE_FILE_CEILING_BYTES,
            },
            reportedLimitContext,
          );
        return undefined;
      },
    }),
  );
  // A report verified against the file identity survives finalization
  // failures (close errors, cancellation during close) as partial Evidence.
  if (completed !== undefined) primary.retainPartialObservation(completed);
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    VISUAL_BASIC_PROVIDER.id,
    OPERATION,
    observed,
  );
};
