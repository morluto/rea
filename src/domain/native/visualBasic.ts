import { z } from "zod";
import { MAX_INSPECT_PE_FILE_BYTES } from "./peResources.js";
import { peImageBaseSchema, peVaSchema } from "./peAddressSpace.js";
import {
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { BINARY_ARCHITECTURES } from "../binaryTargetTypes.js";
import { digestSchema } from "../digests.js";
import { BinaryReader } from "../binaryContainer.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";

/**
 * Classic Visual Basic (VB5/VB6) image structures. Layouts follow the
 * structures MSVBVM50/MSVBVM60 read at startup; the compiler never documented
 * them, so every pointer is validated against the image mappings and a
 * structure that does not validate is reported as an issue, never guessed.
 */

/** `VB5!`, the VBHeader signature both VB5 and VB6 compilers write. */
export const VB_HEADER_MAGIC = Buffer.from("VB5!", "latin1");
export const VB_HEADER_MAGIC_HEX = VB_HEADER_MAGIC.toString("hex");
export const VB_HEADER_BYTES = 0x68;
/** ProjectInfo (ProjectData) up to and including `lpNativeCode`. */
export const VB_PROJECT_INFO_READ_BYTES = 0x24;
/** Complete ProjectInfo, including the 528-byte path buffer and external table. */
export const VB_PROJECT_INFO_BYTES = 0x23c;
export const VB_OBJECT_TABLE_BYTES = 0x54;
export const VB_PUBLIC_OBJECT_DESCRIPTOR_BYTES = 0x30;
export const VB_OBJECT_INFO_BYTES = 0x38;
export const VB_OPTIONAL_OBJECT_INFO_BYTES = 0x40;
export const VB_CONTROL_INFO_BYTES = 0x28;
export const VB_GUI_TABLE_ENTRY_BYTES = 0x50;
/** ProcDscInfo base header; the P-code stream ends where it starts. */
export const VB_PROC_DSC_INFO_BYTES = 0x18;
/** `push imm32; call rel32`: the EXE entry stub that hands the VBHeader to ThunRTMain. */
export const VB_ENTRY_STUB_BYTES = 10;
/** `jmp dword ptr [imm32]`, the import thunk the entry stub calls. */
export const VB_IMPORT_JUMP_BYTES = 6;
/** The longest P-code method stub: `xor eax, eax; mov edx, imm32; ...`. */
export const VB_PCODE_STUB_PROBE_BYTES = 7;
/** NUL-termination read allowance for one ANSI name. */
export const VB_NAME_MAX_BYTES = 1024;
/** Runtime DLLs whose `ThunRTMain` starts a VB5 or VB6 EXE. */
export const VB_RUNTIME_DLLS = ["MSVBVM60.DLL", "MSVBVM50.DLL"] as const;
export const VB_RUNTIME_ENTRY = "ThunRTMain";
/**
 * Export ordinals of ThunRTMain in the VB5 and VB6 runtime export tables.
 */
export const VB_RUNTIME_ENTRY_ORDINALS: Readonly<Record<string, number>> = {
  "MSVBVM60.DLL": 100,
  "MSVBVM50.DLL": 100,
};

/** Object type flag: the object exposes a COM interface (classes, forms). */
export const VB_OBJECT_HAS_INTERFACE = 0x02;
/** Object type flag: the object is a Form. Other designers use different bits. */
export const VB_OBJECT_IS_VISUAL = 0x80;

/** `max_objects`: public object descriptors examined. */
export const VB_OBJECT_BUDGET = {
  minimum: 1,
  maximum: 0xffff,
  default_value: 4096,
  unit: "count",
} as const satisfies ParameterBudget;
/** `max_controls`: ControlInfo records examined across every object. */
export const VB_CONTROL_BUDGET = {
  minimum: 1,
  maximum: 1_048_576,
  default_value: 16384,
  unit: "count",
} as const satisfies ParameterBudget;
/** `max_methods`: method names and P-code method entries examined across every object. */
export const VB_METHOD_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 65536,
  unit: "count",
} as const satisfies ParameterBudget;

export const inspectVisualBasicInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE executable",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PE_FILE_BYTES)
    .default(67_108_864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, imports and the VB structures they reach (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_objects: parameterBudgetSchema(VB_OBJECT_BUDGET).describe(
    "Maximum VB objects (forms, modules, classes) to decode; the rest are counted and coverage is partial",
  ),
  max_controls: parameterBudgetSchema(VB_CONTROL_BUDGET).describe(
    "Maximum form controls to decode across every object; the rest are skipped and coverage is partial",
  ),
  max_methods: parameterBudgetSchema(VB_METHOD_BUDGET).describe(
    "Maximum method names and P-code method entries to decode across every object; the rest are skipped and coverage is partial",
  ),
});
export type InspectVisualBasicInput = z.infer<
  typeof inspectVisualBasicInputSchema
>;

const uint = z.number().int().min(0).max(0xffffffff);
const u16 = z.number().int().min(0).max(0xffff);

/** A structure's RVA and the file offset it maps to. */
const placeSchema = z.strictObject({ rva: uint, offset: uint });
/** A variable-length range's RVA, file offset and byte length. */
const rangeSchema = z.strictObject({ rva: uint, offset: uint, bytes: uint });

/**
 * One ANSI string as stored. `text` holds it when every byte is ASCII;
 * otherwise the code page is unknown, `text` is null and `hex` keeps the bytes.
 */
const ansiStringSchema = z
  .strictObject({
    rva: uint,
    offset: uint,
    text: z.string().nullable(),
    hex: z
      .string()
      .regex(/^(?:[0-9a-f]{2})+$/u)
      .nullable(),
  })
  .refine((value) => (value.text === null) !== (value.hex === null), {
    message: "Exactly one of text and hex is present",
  });

/** A fixed-size, NUL-padded ANSI field inside a structure. */
const fixedAnsiSchema = z
  .strictObject({
    text: z.string().nullable(),
    hex: z
      .string()
      .regex(/^(?:[0-9a-f]{2})*$/u)
      .nullable(),
  })
  .refine((value) => (value.text === null) !== (value.hex === null), {
    message: "Exactly one of text and hex is present",
  });

export const VB_ISSUE_REASONS = [
  "unmapped",
  "ambiguous_mapping",
  "unterminated",
  "back_pointer_mismatch",
  "size_mismatch",
  /** A nonzero count whose table pointer is null: the records are not read. */
  "null_table",
  /** The import table could not be read, or was read only in part, so the runtime call stays unresolved. */
  "imports_unreadable",
  /** Imports claiming the called slot name different targets, so the runtime call stays unresolved. */
  "conflicting_imports",
  /** The runtime uses a method layout this static reader does not decode. */
  "unsupported_layout",
] as const;

/** A pointer or structure that did not validate; what it would have held is unknown. */
const issueSchema = z.strictObject({
  /** The structure or field whose pointer did not validate. */
  structure: z.string().min(1),
  /** The object or entry index, when the structure belongs to one. */
  index: uint.nullable(),
  /** The pointer as stored. */
  va: peVaSchema,
  reason: z.enum(VB_ISSUE_REASONS),
  message: z.string().min(1),
});

const headerSchema = z.strictObject({
  place: placeSchema,
  runtime_build: u16,
  runtime_revision: u16,
  /** `szLangDll`: `*` when the project uses no satellite language DLL. */
  lang_dll: fixedAnsiSchema,
  sec_lang_dll: fixedAnsiSchema,
  lcid: uint,
  sec_lcid: uint,
  /** `lpSubMain`: Sub Main's address, or null when the project starts with a form. */
  sub_main_va: peVaSchema.nullable(),
  thread_flags: uint,
  thread_count: uint,
  form_count: u16,
  external_count: u16,
  thunk_count: uint,
  /** Header-relative strings; null when the offset is zero. */
  project_description: ansiStringSchema.nullable(),
  project_exe_name: ansiStringSchema.nullable(),
  project_help_file: ansiStringSchema.nullable(),
  project_name: ansiStringSchema.nullable(),
});

const projectSchema = z.strictObject({
  place: placeSchema,
  /** `dwVersion`, 500 (0x1F4) for VB5 and VB6. */
  version: uint,
  code_start_va: peVaSchema,
  code_end_va: peVaSchema,
  data_size: uint,
  /** `lpNativeCode`: zero in a P-code build, nonzero in a native build. */
  native_code_va: peVaSchema.nullable(),
});

const objectTableSchema = z.strictObject({
  place: placeSchema,
  /** `wTotalObjects`: the declared length of the object array. */
  total_objects: u16,
  compiled_objects: u16,
  objects_in_use: u16,
  project_name: ansiStringSchema.nullable(),
});

export const VB_OBJECT_KINDS = ["module", "interface-object", "form"] as const;
export const VB_METHOD_CODE = [
  "p-code",
  "null",
  "not-p-code",
  "unknown",
] as const;

const methodSchema = z.strictObject({
  index: uint,
  /** The method table entry as stored; null when it is zero or 0xFFFFFFFF. */
  entry_va: peVaSchema.nullable(),
  /**
   * `p-code` when the entry (or its `mov edx` stub) reaches a ProcDscInfo
   * whose first field points back to this object's ObjectInfo; `null` for an
   * empty slot; `not-p-code` when the entry and descriptor are readable but
   * fail those checks; `unknown` when the entry or the descriptor its stub
   * names is not file-backed, with the reason in `issues`.
   */
  code: z.enum(VB_METHOD_CODE),
  descriptor: placeSchema.nullable(),
  /** The P-code stream that ends at the descriptor. */
  pcode: rangeSchema.nullable(),
  frame_bytes: u16.nullable(),
  argument_bytes: u16.nullable(),
});

const controlSchema = z.strictObject({
  index: uint,
  place: placeSchema,
  name: ansiStringSchema.nullable(),
  /** The interface GUID the control's `lpGuid` names, in registry format. */
  type_guid: z.string().nullable(),
  /** `wIndex`, 0xFFFF for the form itself. */
  control_id: u16,
  event_handler_slots: u16,
});

const objectSchema = z.strictObject({
  index: uint,
  /** PublicObjectDescriptor. */
  descriptor: placeSchema,
  /** ObjectInfo; null when its pointer did not validate. */
  info: placeSchema.nullable(),
  /** OptionalObjectInfo, present for classes and forms. */
  optional_info: placeSchema.nullable(),
  name: ansiStringSchema.nullable(),
  /** `fObjectType` as stored. */
  type_flags: uint,
  /**
   * `module` without the interface flag (0x02), `form` with it and the
   * form flag (0x80), otherwise `interface-object`. Interface-bearing flags
   * alone do not establish a class rather than another designer.
   */
  kind: z.enum(VB_OBJECT_KINDS),
  /** `dwMethodCount`: public method names declared in the descriptor. */
  method_name_count: uint,
  /**
   * Method names by slot. A slot is null when its pointer is zero or does
   * not reach a NUL-terminated VB identifier; compilers leave other data in
   * some slots, so those are counted, not reported as names. Empty for a
   * standard module whose names table pointer is null, which VB6 emits for
   * modules; for a class or form that is a `null_table` issue.
   */
  method_names: z.array(ansiStringSchema.nullable()),
  /** Nonzero slots whose pointer did not reach a VB identifier. */
  unresolved_method_name_slots: uint,
  /** `wMethodCount` in ObjectInfo: the method dispatch table length. */
  method_table_count: u16.nullable(),
  /** Decoded method table entries; read in P-code builds only. */
  methods: z.array(methodSchema),
  /** `wEventCount` from OptionalObjectInfo. */
  event_count: u16.nullable(),
  /** `dwControlCount` from OptionalObjectInfo. */
  control_count: uint.nullable(),
  controls: z.array(controlSchema),
});

const guiEntrySchema = z.strictObject({
  index: uint,
  place: placeSchema,
  /** `dwEntrySize` as stored; 0x50 in every validated entry. */
  entry_bytes: uint,
  form_guid: z.string(),
  /** Packed GUI type and flag bits from offset 0x28, without interpretation. */
  object_type_raw: uint,
  /** The serialized form properties; null when the pointer is zero. */
  form_data: rangeSchema.nullable(),
});

const runtimeSchema = z.strictObject({
  /** The import descriptor's DLL name, as stored. */
  dll: z.string().min(1),
  function: z.literal(VB_RUNTIME_ENTRY),
  /** The import ordinal when the image imports ThunRTMain by ordinal. */
  ordinal: u16.nullable(),
  /** The import address table slot the entry stub jumps through. */
  iat_rva: uint,
});

const entrySchema = z.strictObject({
  rva: uint,
  offset: uint,
  /** The `push imm32` operand: the VBHeader's virtual address. */
  header_va: peVaSchema,
  /** The first 4 bytes at `header_va`; null when they are not file-backed. */
  header_magic_hex: z
    .string()
    .regex(/^[0-9a-f]{8}$/u)
    .nullable(),
  /** The `call rel32` target's RVA. */
  call_target_rva: uint,
});

export const VB_UNKNOWN_REASONS = [
  "not_x86",
  "no_entry_stub",
  "header_unmapped",
  "header_magic_mismatch",
  "runtime_call_unresolved",
] as const;
export const VB_STOP_REASONS = [
  "max_objects",
  "max_controls",
  "max_methods",
] as const;

const coverageSchema = z.strictObject({
  /**
   * `complete` when every declared object, control, method name and P-code
   * entry was decoded and every pointer validated; `partial` otherwise.
   */
  status: knownCoverageStatusSchema,
  /** The first per-call cap that stopped decoding, or null. */
  stop_reason: z.enum(VB_STOP_REASONS).nullable(),
  declared_objects: uint,
  examined_objects: uint,
  examined_controls: uint,
  examined_methods: uint,
  issues: uint,
});

/** Report fields without the cross-field checks, for projections that pick them. */
export const visualBasicFieldsSchema = z.strictObject({
  artifact: z.strictObject({
    path: localPathStringSchema,
    sha256: digestSchema,
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  format: z.literal("pe"),
  architecture: z.enum(BINARY_ARCHITECTURES).nullable(),
  image_base: peImageBaseSchema,
  verdict: z.strictObject({
    status: z.enum(["identified", "unknown"]),
    unknown_reason: z.enum(VB_UNKNOWN_REASONS).nullable(),
    basis: z.string().min(1),
  }),
  entry: entrySchema.nullable(),
  runtime: runtimeSchema.nullable(),
  /** From ProjectInfo `lpNativeCode`; null when the project was not decoded. */
  compilation: z.enum(["native", "p-code"]).nullable(),
  header: headerSchema.nullable(),
  project: projectSchema.nullable(),
  object_table: objectTableSchema.nullable(),
  objects: z.array(objectSchema),
  gui_table: z.array(guiEntrySchema),
  issues: z.array(issueSchema),
  coverage: coverageSchema,
  limitations: z.array(z.string().min(1)).min(1),
});

export const visualBasicSchema = visualBasicFieldsSchema.superRefine(
  (report, context) => {
    const expected = classifyVisualBasic(report);
    if (
      expected.status !== report.verdict.status ||
      expected.unknown_reason !== report.verdict.unknown_reason ||
      expected.basis !== report.verdict.basis
    )
      context.addIssue({
        code: "custom",
        path: ["verdict"],
        message:
          "Verdict does not follow from the entry stub, header and runtime import",
      });
    if (
      report.header !== null &&
      report.entry?.header_magic_hex !== VB_HEADER_MAGIC_HEX
    )
      context.addIssue({
        code: "custom",
        path: ["header"],
        message: "A header is decoded only behind a VB5! signature",
      });
    const expectedCompilation =
      report.project === null
        ? null
        : report.project.native_code_va === null
          ? "p-code"
          : "native";
    if (report.compilation !== expectedCompilation)
      context.addIssue({
        code: "custom",
        path: ["compilation"],
        message: "Compilation follows from ProjectInfo lpNativeCode",
      });
    const partial =
      report.coverage.stop_reason !== null || report.issues.length > 0;
    if ((report.coverage.status === "partial") !== partial)
      context.addIssue({
        code: "custom",
        path: ["coverage", "status"],
        message:
          "Coverage is partial exactly when a cap stopped decoding or a structure did not validate",
      });
    if (report.coverage.issues !== report.issues.length)
      context.addIssue({
        code: "custom",
        path: ["coverage", "issues"],
        message: "Coverage counts every reported issue",
      });
  },
);

export type VisualBasicReport = z.infer<typeof visualBasicSchema>;
export type VisualBasicObject = VisualBasicReport["objects"][number];
export type VisualBasicMethod = VisualBasicObject["methods"][number];
export type VisualBasicControl = VisualBasicObject["controls"][number];
export type VisualBasicGuiEntry = VisualBasicReport["gui_table"][number];
export type VisualBasicIssue = VisualBasicReport["issues"][number];
export type VisualBasicAnsiString = z.infer<typeof ansiStringSchema>;
export type VisualBasicVerdict = VisualBasicReport["verdict"];
export type VisualBasicEntry = NonNullable<VisualBasicReport["entry"]>;
export type VisualBasicUnknownReason = (typeof VB_UNKNOWN_REASONS)[number];

/**
 * The verdict follows from what the entry stub reached: a validated `VB5!`
 * header called into `ThunRTMain` of MSVBVM50/60 is identified; any earlier
 * stop is unknown with the step that failed.
 */
export const classifyVisualBasic = (
  report: Pick<
    VisualBasicReport,
    "architecture" | "entry" | "header" | "runtime"
  >,
): VisualBasicVerdict => {
  const { entry, header, runtime } = report;
  if (entry !== null && header !== null && runtime !== null)
    return {
      status: "identified",
      unknown_reason: null,
      basis: `The entry point pushes the VB5! header at ${entry.header_va} and calls ${runtime.function} imported from ${runtime.dll}.`,
    };
  const reason: VisualBasicUnknownReason =
    entry === null
      ? report.architecture === "x86"
        ? "no_entry_stub"
        : "not_x86"
      : entry.header_magic_hex === null
        ? "header_unmapped"
        : entry.header_magic_hex !== VB_HEADER_MAGIC_HEX
          ? "header_magic_mismatch"
          : "runtime_call_unresolved";
  return {
    status: "unknown",
    unknown_reason: reason,
    basis: UNKNOWN_BASIS[reason],
  };
};

const UNKNOWN_BASIS: Readonly<Record<VisualBasicUnknownReason, string>> = {
  not_x86:
    "The image is not 32-bit x86; VB5 and VB6 compile only x86 PE32 images.",
  no_entry_stub:
    "The entry point does not start with push imm32; call rel32, the stub a VB5/VB6 EXE uses to pass its VBHeader to ThunRTMain.",
  header_unmapped:
    "The address the entry stub pushes does not map to file-backed bytes.",
  header_magic_mismatch:
    "The structure the entry stub pushes does not start with VB5!.",
  runtime_call_unresolved:
    "The VB5! header was decoded, but the entry stub's call does not reach ThunRTMain imported from MSVBVM60.DLL or MSVBVM50.DLL.",
};

/** VB5/VB6 images are little-endian x86; callers pass spans of the declared size. */
const littleEndian = (bytes: Buffer) => new BinaryReader(bytes, true, "pe");

/** The VBHeader VA and call displacement of a `push imm32; call rel32` entry stub. */
export const readVbEntryStub = (
  bytes: Buffer,
):
  | { readonly headerVa: number; readonly callDisplacement: number }
  | undefined =>
  bytes.length >= VB_ENTRY_STUB_BYTES && bytes[0] === 0x68 && bytes[5] === 0xe8
    ? entryStubFields(littleEndian(bytes))
    : undefined;

const entryStubFields = (reader: BinaryReader) => ({
  headerVa: reader.u32(1),
  callDisplacement: reader.i32(6),
});

/** The IAT slot VA of a `jmp dword ptr [imm32]` import thunk. */
export const readImportJump = (bytes: Buffer): number | undefined =>
  bytes.length >= VB_IMPORT_JUMP_BYTES && bytes[0] === 0xff && bytes[1] === 0x25
    ? littleEndian(bytes).u32(2)
    : undefined;

/**
 * The ProcDscInfo VA a P-code method stub loads into EDX
 * (`mov edx, imm32` or `xor eax, eax; mov edx, imm32`), or undefined when
 * the entry is not such a stub and may point at the descriptor itself.
 */
export const readPcodeStubDescriptor = (bytes: Buffer): number | undefined => {
  if (bytes.length >= 5 && bytes[0] === 0xba) return littleEndian(bytes).u32(1);
  if (
    bytes.length >= VB_PCODE_STUB_PROBE_BYTES &&
    bytes[0] === 0x33 &&
    bytes[1] === 0xc0 &&
    bytes[2] === 0xba
  )
    return littleEndian(bytes).u32(3);
  return undefined;
};

/** VBHeader fields; string fields are header-relative offsets. */
export const decodeVbHeader = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    magic: bytes.subarray(0, 4),
    runtimeBuild: reader.u16(0x04),
    langDll: bytes.subarray(0x06, 0x14),
    secLangDll: bytes.subarray(0x14, 0x22),
    runtimeRevision: reader.u16(0x22),
    lcid: reader.u32(0x24),
    secLcid: reader.u32(0x28),
    subMain: reader.u32(0x2c),
    projectInfo: reader.u32(0x30),
    threadFlags: reader.u32(0x3c),
    threadCount: reader.u32(0x40),
    formCount: reader.u16(0x44),
    externalCount: reader.u16(0x46),
    thunkCount: reader.u32(0x48),
    guiTable: reader.u32(0x4c),
    description: reader.u32(0x58),
    exeName: reader.u32(0x5c),
    helpFile: reader.u32(0x60),
    projectName: reader.u32(0x64),
  };
};

/** ProjectInfo fields through `lpNativeCode`. */
export const decodeProjectInfo = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    version: reader.u32(0x00),
    objectTable: reader.u32(0x04),
    codeStart: reader.u32(0x0c),
    codeEnd: reader.u32(0x10),
    dataSize: reader.u32(0x14),
    nativeCode: reader.u32(0x20),
  };
};

export const decodeObjectTable = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    totalObjects: reader.u16(0x2a),
    compiledObjects: reader.u16(0x2c),
    objectsInUse: reader.u16(0x2e),
    objectArray: reader.u32(0x30),
    projectName: reader.u32(0x40),
  };
};

export const decodePublicObjectDescriptor = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    objectInfo: reader.u32(0x00),
    name: reader.u32(0x18),
    methodCount: reader.u32(0x1c),
    methodNames: reader.u32(0x20),
    typeFlags: reader.u32(0x28),
  };
};

export const decodeObjectInfo = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    publicObject: reader.u32(0x18),
    methodCount: reader.u16(0x20),
    methods: reader.u32(0x24),
    constants: reader.u32(0x34),
  };
};

export const decodeOptionalObjectInfo = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    controlCount: reader.u32(0x20),
    controls: reader.u32(0x24),
    eventCount: reader.u16(0x28),
  };
};

export const decodeControlInfo = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    eventHandlerSlots: reader.u16(0x02),
    guid: reader.u32(0x08),
    controlId: reader.u16(0x0c),
    name: reader.u32(0x20),
  };
};

export const decodeGuiTableEntry = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    entryBytes: reader.u32(0x00),
    formGuid: bytes.subarray(0x04, 0x14),
    objectTypeRaw: reader.u32(0x28),
    formDataBytes: reader.u32(0x40),
    formData: reader.u32(0x48),
  };
};

export const decodeProcDscInfo = (bytes: Buffer) => {
  const reader = littleEndian(bytes);
  return {
    objectInfo: reader.u32(0x00),
    argumentBytes: reader.u16(0x04),
    frameBytes: reader.u16(0x06),
    pcodeBytes: reader.u16(0x08),
  };
};

/**
 * The object kind its type flags declare: no interface flag is a standard
 * module; a form also sets the form bit. Other interface-bearing objects
 * include classes and designers whose source type cannot be established.
 */
export const visualBasicObjectKind = (
  flags: number,
): VisualBasicObject["kind"] =>
  (flags & VB_OBJECT_HAS_INTERFACE) === 0
    ? "module"
    : (flags & VB_OBJECT_IS_VISUAL) === 0
      ? "interface-object"
      : "form";

/**
 * Classes and forms carry an OptionalObjectInfo after their ObjectInfo;
 * standard modules do not.
 */
export const hasOptionalObjectInfo = (flags: number): boolean =>
  (flags & VB_OBJECT_HAS_INTERFACE) !== 0;

/** ASCII text, or the raw bytes when any byte leaves ASCII and the code page is unknown. */
export const ansiText = (
  bytes: Buffer,
): { readonly text: string | null; readonly hex: string | null } =>
  bytes.every((byte) => byte < 0x80)
    ? { text: bytes.toString("latin1"), hex: null }
    : { text: null, hex: bytes.toString("hex") };

/** A fixed NUL-padded field up to its first NUL. */
export const fixedAnsiText = (bytes: Buffer) => {
  const end = bytes.indexOf(0);
  return ansiText(end < 0 ? bytes : bytes.subarray(0, end));
};

/** A 16-byte little-endian GUID in registry format. */
export const formatGuid = (bytes: Buffer): string => {
  const hex = (value: number, digits: number) =>
    value.toString(16).padStart(digits, "0");
  const reader = littleEndian(bytes);
  const tail = bytes.subarray(8, 16).toString("hex");
  return `{${hex(reader.u32(0), 8)}-${hex(reader.u16(4), 4)}-${hex(reader.u16(6), 4)}-${tail.slice(0, 4)}-${tail.slice(4)}}`.toUpperCase();
};

/**
 * A VB identifier as the compiler stores it: a letter, then letters, digits
 * or underscores. Bytes above 0x7F are accepted as DBCS identifier bytes.
 */
export const isVbIdentifier = (bytes: Buffer): boolean =>
  bytes.length > 0 &&
  bytes.length <= 255 &&
  bytes.every(
    (byte, index) =>
      byte >= 0x80 ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (index > 0 && ((byte >= 0x30 && byte <= 0x39) || byte === 0x5f)),
  );

/** A 32-bit VB pointer that marks an empty slot. */
export const isNullVbPointer = (va: number): boolean =>
  va === 0 || va === 0xffffffff;
