import { createLoadImageChecks } from "./GhidraLoadImageChecks.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import {
  nativeLoadImageSchema,
  type NativeLoadImage,
  type NativeLoadImageObservation,
} from "../domain/native/nativeLoadImage.js";
import type { DosMzHeader, MzHeaderEvidence } from "../domain/dosMz.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { validateDosComLength } from "../domain/dosCom.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  GHIDRA_RAW_ENTRY_CONTEXT,
  ghidraRawBinaryLanguage,
  ghidraRawProcessorLabels,
} from "./GhidraRawBinaryLanguage.js";
import {
  RAW_CALLER_ENTRY,
  isLegacyRawLoad,
  rawEntryRoleAndBasis,
} from "../domain/rawBinary.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import {
  GHIDRA_COM_EXECUTABLE_FORMAT,
  type GhidraComImportSelection,
} from "./GhidraComImport.js";

const address = (offset: number): string => `0x${offset.toString(16)}`;
const GHIDRA_DOS_LOAD_VERIFICATION_LIMITATION =
  "Verification covers original/modified FileBytes, every initialized target-backed header/module mapping, relocation records and the external entry point. Ghidra relocation symbol names are retained observations, not independently verified. Mapping ends are inclusive.";
const limitations = [
  GHIDRA_DOS_LOAD_VERIFICATION_LIMITATION,
  "Appended overlay bytes are identified by file extent and included in FileBytes identity; they must not be mapped as initialized header/module memory. Uninitialized allocations are reported but their contents and DOS runtime behavior are not verified.",
  "The fixed load segment 0x1000 describes Ghidra's analysis image, not a running DOS process. Verified import does not establish original source ownership or recovered program behavior.",
  "A mismatching memory digest identifies the reported source range; it does not locate the first differing byte inside that range.",
];

export type GhidraDosImage = {
  readonly kind: "exact";
  readonly header: DosMzHeader;
  readonly loadSegment: number;
  readonly modified: Buffer;
  /** The independent DOS check does not attest Ghidra's symbol name. */
  readonly expectedRelocations: readonly Omit<
    NativeLoadImageObservation["relocations"][number],
    "symbol"
  >[];
};

type GhidraDosOrderDependent = { readonly kind: "order-dependent" };

/** Prepare initialized bytes and relocation facts without copying overlays. */
export const prepareGhidraDosLoadImage = (
  bytes: Buffer,
  evidence: MzHeaderEvidence,
): Result<GhidraDosImage | GhidraDosOrderDependent, string> => {
  if (evidence.windowsHeader.state === "candidate")
    return err("MZ Windows new-header candidate is unresolved");
  if (evidence.windowsHeader.state === "header-needed")
    return err("MZ Windows new-header pointer is outside the bounded prefix");
  if (evidence.windowsHeader.state === "signature-needed")
    return err("MZ Windows new-header signature is outside the bounded prefix");
  if (evidence.windowsHeader.state === "declared")
    return err("MZ declares a Windows new header; it is not a DOS-only image");
  const parsed = evidence.dos;
  if (!parsed.ok) return parsed;
  const header = parsed.value;
  if (header.imageBytes > bytes.length)
    return err("DOS MZ initialized image was not completely captured");
  const loadSegment = 0x1000;
  const modified = Buffer.from(bytes.subarray(0, header.imageBytes));
  const reader = new BinaryReader(bytes, true, "dos-mz");
  const fixedOffsets = new Set<number>();
  const expectedRelocations: GhidraDosImage["expectedRelocations"][number][] =
    [];
  for (const {
    segment,
    offset,
    moduleOffset,
    fileOffset,
  } of header.relocations) {
    // Ghidra derives each word from file bytes, then applies the fixups in
    // an unspecified order. Adjacent words disagree at the shared byte:
    // one adds 0x10 to it as a high byte and the other keeps it as a low byte.
    if (fixedOffsets.has(fileOffset - 1) || fixedOffsets.has(fileOffset + 1))
      return ok({ kind: "order-dependent" });
    fixedOffsets.add(fileOffset);
    const relocated = (reader.u16(fileOffset) + loadSegment) & 0xffff;
    modified.writeUInt16LE(relocated, fileOffset);
    // The exact layout admits disjoint or identical writes, so later records
    // cannot change this final memory window.
    expectedRelocations.push({
      address: address(loadSegment * 16 + moduleOffset),
      segment: (loadSegment + segment) & 0xffff,
      offset,
      status: "APPLIED",
      type: 0,
      values: [segment, offset, relocated],
      original_bytes_hex: bytes.toString("hex", fileOffset, fileOffset + 2),
      memory_bytes_hex: modified.toString("hex", fileOffset, fileOffset + 2),
    });
  }
  return ok({
    kind: "exact",
    header,
    loadSegment,
    modified,
    expectedRelocations,
  });
};

export type GhidraDosLoadImageSource = {
  readonly sha256: string;
  readonly fileBytes: number;
  readonly image:
    | (GhidraDosImage & { readonly modifiedSha256: string })
    | GhidraDosOrderDependent;
};

/** Verify measured MZ import state against complete identity and prepared image facts. */
export const attestGhidraDosLoadImage = (
  source: GhidraDosLoadImageSource,
  targetSha256: string,
  observations: NativeLoadImageObservation,
): Result<NativeLoadImage, string> => {
  if (source.sha256 !== targetSha256)
    return err(
      "Ghidra load-image snapshot digest does not match the admitted target",
    );
  if (source.image.kind === "order-dependent")
    return ok(
      nativeLoadImageSchema.parse({
        status: "unsupported",
        reason:
          "Overlapping DOS MZ relocation writes have no established application order.",
        observations,
        limitations: [
          "Ghidra derives relocation values from original file words. The reported relocation records and memory bytes are measurements from this import; independent final-byte verification requires an established write order.",
        ],
      }),
    );
  const { header, loadSegment, modified, modifiedSha256, expectedRelocations } =
    source.image;
  const { checks, check } = createLoadImageChecks();
  check(
    "executable_format",
    "Old-style DOS Executable (MZ)",
    observations.executable_format,
  );
  check("language_id", "x86:LE:16:Real Mode", observations.language_id);
  check("compiler_spec_id", "default", observations.compiler_spec_id);
  check("image_base", "0x0", observations.image_base);
  check("default_address_space", "ram", observations.default_address_space);
  check("source_file_count", 1, observations.source_files.length);
  const observedSource = observations.source_files[0];
  check("source_file_size", source.fileBytes, observedSource?.size ?? null);
  check(
    "original_file_sha256",
    targetSha256,
    observedSource?.original_sha256 ?? null,
  );
  check(
    "modified_file_sha256",
    modifiedSha256,
    observedSource?.modified_sha256 ?? null,
  );
  const entryAddress = address(
    ((loadSegment + header.entrySegment) & 0xffff) * 16 + header.entryOffset,
  );
  check("entry_points", [entryAddress], [...observations.entry_points].sort());
  // A multiset preserves duplicate relocations and aliases; iteration order is not semantic.
  const rows = (
    values: readonly (GhidraDosImage["expectedRelocations"][number] & {
      readonly symbol?: string | null;
    })[],
  ): string[] =>
    values
      // The independent DOS check does not attest Ghidra's symbol name.
      .map(
        ({ segment: _segment, offset: _offset, symbol: _symbol, ...value }) =>
          JSON.stringify(value),
      )
      .sort();
  check(
    "relocation_address_aliases",
    [],
    observations.relocations.filter(
      (row) =>
        row.segment === null ||
        row.offset === null ||
        address(row.segment * 16 + row.offset) !== row.address,
    ),
  );
  check(
    "relocation_records",
    rows(expectedRelocations),
    rows(observations.relocations),
  );

  checkMappings(header, loadSegment * 16, modified, observations, check);
  return ok(
    nativeLoadImageSchema.parse({
      status: checks.every((item) => item.matched) ? "verified" : "mismatch",
      format: "dos-mz",
      target_sha256: targetSha256,
      load_segment: loadSegment,
      header_bytes: header.headerBytes,
      module_bytes: header.moduleBytes,
      overlay_bytes: header.overlayBytes,
      entry: {
        relative_segment: header.entrySegment,
        offset: header.entryOffset,
        linear_address: entryAddress,
      },
      observations,
      checks,
      limitations,
    }),
  );
};

const checkMappings = (
  header: Pick<DosMzHeader, "headerBytes" | "imageBytes">,
  loadBase: number,
  modified: Buffer,
  observations: NativeLoadImageObservation,
  check: ReturnType<typeof createLoadImageChecks>["check"],
): void => {
  const backed = observations.mappings.filter(
    (mapping) => mapping.source_file_index !== null,
  );
  const sorted = [...backed].sort(
    (left, right) => (left.file_offset ?? -1) - (right.file_offset ?? -1),
  );
  let covered = 0;
  for (let index = 0; index < sorted.length; index += 1) {
    const mapping = sorted[index];
    if (mapping === undefined) continue;
    const start = mapping.file_offset;
    const end = start === null ? null : start + mapping.length;
    const headerMapping =
      start !== null && end !== null && start >= 0 && end <= header.headerBytes;
    const moduleMapping =
      start !== null &&
      end !== null &&
      start >= header.headerBytes &&
      end <= header.imageBytes;
    const at = `mapping[${index}]`;
    check(
      `${at}.source_file_index`,
      0,
      mapping.source_file_index,
      start,
      mapping.start,
    );
    check(`${at}.file_coverage_start`, covered, start, start, mapping.start);
    check(
      `${at}.partition`,
      true,
      headerMapping || moduleMapping,
      start,
      mapping.start,
    );
    check(`${at}.initialized`, true, mapping.initialized, start, mapping.start);
    check(`${at}.loaded`, moduleMapping, mapping.loaded, start, mapping.start);
    check(
      `${at}.overlay`,
      headerMapping,
      mapping.overlay,
      start,
      mapping.start,
    );
    check(
      `${at}.address_space`,
      headerMapping ? "HEADER" : observations.default_address_space,
      mapping.address_space,
      start,
      mapping.start,
    );
    const expectedStart =
      start === null
        ? null
        : headerMapping
          ? `HEADER:${address(start)}`
          : address(loadBase + start - header.headerBytes);
    const expectedEnd =
      start === null
        ? null
        : headerMapping
          ? `HEADER:${address(start + mapping.length - 1)}`
          : address(loadBase + start - header.headerBytes + mapping.length - 1);
    check(`${at}.start`, expectedStart, mapping.start, start, mapping.start);
    check(`${at}.end`, expectedEnd, mapping.end, start, mapping.end);
    check(
      `${at}.memory_sha256`,
      start !== null && end !== null && end <= modified.length
        ? sha256Hex(modified.subarray(start, end))
        : null,
      mapping.sha256,
      start,
      mapping.start,
    );
    covered = end ?? covered;
  }
  check("initialized_file_coverage_end", header.imageBytes, covered);
  check(
    "initialized_unbacked_mappings",
    [],
    observations.mappings.filter(
      (mapping) => mapping.initialized && mapping.source_file_index === null,
    ),
  );
};

const ZERO_PSP_SHA256 = sha256Hex(Buffer.alloc(0x100));

const observedComLoader = (
  format: string,
): GhidraComImportSelection["loader"] | null =>
  format === GHIDRA_COM_EXECUTABLE_FORMAT
    ? "ComLoader"
    : format === "Raw Binary"
      ? "BinaryLoader"
      : null;

const observedComLoadAddress = (
  start: string | null,
): GhidraComImportSelection["loadAddress"] | null =>
  start === "0x100" ? "0000:0100" : start === "0x10100" ? "1000:0100" : null;

const COM_HEADERLESS_LIMITATION =
  "DOS COM is a headerless interpretation explicitly selected by the caller, not format identification from file bytes.";
const COM_UNVERIFIED_RUNTIME_LIMITATION =
  "The initial stack contents/registers, DOS interrupts, PC-98 devices and runtime behavior are not modeled or verified. No original executable bytes are changed.";
const COM_MAPPING_END_LIMITATION =
  "Mapping ends are inclusive; a mismatching digest identifies its source range, not the first differing byte.";

/** Coordinates and limitations for one measured COM layout, not the selector. */
const appliedComLayout = (
  loader: GhidraComImportSelection["loader"] | null,
  loadAddress: GhidraComImportSelection["loadAddress"] | null,
): {
  readonly loadSegment: number;
  readonly linearAddress: "0x100" | "0x10100";
  readonly limitations: readonly string[];
} | null => {
  if (loader === "ComLoader" && loadAddress === "0000:0100")
    return {
      loadSegment: 0,
      linearAddress: "0x100",
      limitations: [
        COM_HEADERLESS_LIMITATION,
        "Ghidra ComLoader mapped a 256-byte zero-filled PSP placeholder at 0000:0000 and the file at 0000:0100 (linear 0x100). The placeholder is not file-backed and is not an observed DOS PSP.",
        "Verification covers complete original/modified source identity, the placeholder and mapped file bytes, entry and measured CS/DS/ES/SS entry context. Context 0x0 is imposed for analysis; it is not an observed running process.",
        COM_UNVERIFIED_RUNTIME_LIMITATION,
        COM_MAPPING_END_LIMITATION,
      ],
    };
  if (loader === "BinaryLoader" && loadAddress === "1000:0100")
    return {
      loadSegment: 0x1000,
      linearAddress: "0x10100",
      limitations: [
        COM_HEADERLESS_LIMITATION,
        "The measured BinaryLoader layout places the file at 1000:0100 (linear 0x10100).",
        "Verification covers complete original/modified source identity, mapped file bytes, entry and measured CS/DS/ES/SS entry context. Context 0x1000 is imposed for analysis; it is not an observed running process.",
        "The PSP, initial stack contents/registers, DOS interrupts, PC-98 devices and runtime behavior are not modeled or verified. No original executable bytes are changed.",
        COM_MAPPING_END_LIMITATION,
      ],
    };
  return null;
};

/** Verify the explicit DOS COM interpretation against measured bytes and context. */
export const attestGhidraDosComLoadImage = (
  bytes: Buffer,
  targetSha256: string,
  observations: NativeLoadImageObservation,
  selection: GhidraComImportSelection,
): Result<NativeLoadImage, string> => {
  if (sha256Hex(bytes) !== targetSha256)
    return err("Ghidra COM snapshot digest does not match the admitted target");
  const length = validateDosComLength(bytes.length);
  if (!length.ok) return length;
  const { checks, check } = createLoadImageChecks();
  const source = observations.source_files[0];
  const observedLoader = observedComLoader(observations.executable_format);
  const fileMapping = observations.mappings.find(
    (mapping) => mapping.file_offset === 0 && mapping.source_file_index === 0,
  );
  const observedLoadAddress = observedComLoadAddress(
    fileMapping?.start ?? null,
  );
  check(
    "executable_format",
    selection.executableFormat,
    observations.executable_format,
  );
  check("loader", selection.loader, observedLoader);
  check("load_address", selection.loadAddress, observedLoadAddress);
  check("language_id", "x86:LE:16:Real Mode", observations.language_id);
  check("compiler_spec_id", "default", observations.compiler_spec_id);
  check("image_base", "0x0", observations.image_base);
  check("default_address_space", "ram", observations.default_address_space);
  check("source_file_count", 1, observations.source_files.length);
  check("source_file_size", bytes.length, source?.size ?? null);
  check("original_file_sha256", targetSha256, source?.original_sha256 ?? null);
  check("modified_file_sha256", targetSha256, source?.modified_sha256 ?? null);
  check(
    "entry_points",
    [selection.linearAddress],
    [...observations.entry_points].sort(),
  );
  check(
    "entry_context",
    [
      {
        address: selection.linearAddress,
        registers: ["CS", "DS", "ES", "SS"].map((name) => ({
          name,
          value_hex: selection.segmentRegister,
        })),
      },
    ],
    observations.entry_context,
  );
  check("relocation_records", [], observations.relocations);
  if (selection.loader === "ComLoader")
    checkComLoaderMappings(bytes, observations, check);
  else
    checkMappings(
      { headerBytes: 0, imageBytes: bytes.length },
      0x10100,
      bytes,
      observations,
      check,
    );
  const matched = checks.every((item) => item.matched);
  const applied = appliedComLayout(observedLoader, observedLoadAddress);
  return ok(
    nativeLoadImageSchema.parse({
      status: matched ? "verified" : "mismatch",
      format: "dos-com",
      ...(observedLoader === null ? {} : { loader: observedLoader }),
      ...(observedLoadAddress === null
        ? {}
        : { load_address: observedLoadAddress }),
      ...(selection.fallback === undefined || observedLoader !== "BinaryLoader"
        ? {}
        : { loader_fallback: selection.fallback }),
      target_sha256: targetSha256,
      ...(applied === null
        ? {}
        : {
            load_segment: applied.loadSegment,
            entry: {
              relative_segment: 0,
              offset: 0x100,
              linear_address: applied.linearAddress,
            },
          }),
      header_bytes: 0,
      module_bytes: bytes.length,
      overlay_bytes: 0,
      observations,
      checks,
      limitations:
        applied === null
          ? [
              COM_HEADERLESS_LIMITATION,
              "The measured loader and load address are not a known COM import. checks retain the expected and observed values. No load segment or entry was derived.",
              COM_MAPPING_END_LIMITATION,
            ]
          : [...applied.limitations],
    }),
  );
};

const checkComLoaderMappings = (
  bytes: Buffer,
  observations: NativeLoadImageObservation,
  check: ReturnType<typeof createLoadImageChecks>["check"],
): void => {
  const psp = observations.mappings.find((mapping) => mapping.start === "0x0");
  const code = observations.mappings.find(
    (mapping) => mapping.start === "0x100",
  );
  check("mapping_count", 2, observations.mappings.length);
  check("psp.block", "PSP", psp?.block ?? null);
  check("psp.end", "0xff", psp?.end ?? null, null, psp?.end ?? null);
  check("psp.length", 0x100, psp?.length ?? null);
  check("psp.initialized", true, psp?.initialized ?? null);
  check("psp.loaded", true, psp?.loaded ?? null);
  check("psp.overlay", false, psp?.overlay ?? null);
  check("psp.readable", true, psp?.readable ?? null);
  check("psp.writable", true, psp?.writable ?? null);
  check("psp.executable", false, psp?.executable ?? null);
  check("psp.source_file_index", null, psp?.source_file_index ?? null);
  check("psp.file_offset", null, psp?.file_offset ?? null);
  check("psp.memory_sha256", ZERO_PSP_SHA256, psp?.sha256 ?? null, null, "0x0");
  check("code.block", "CODE", code?.block ?? null);
  check(
    "code.end",
    address(0x100 + bytes.length - 1),
    code?.end ?? null,
    0,
    code?.end ?? null,
  );
  check("code.length", bytes.length, code?.length ?? null, 0, "0x100");
  check("code.initialized", true, code?.initialized ?? null);
  check("code.loaded", true, code?.loaded ?? null);
  check("code.overlay", false, code?.overlay ?? null);
  check("code.readable", true, code?.readable ?? null);
  check("code.writable", true, code?.writable ?? null);
  check("code.executable", false, code?.executable ?? null);
  check("code.source_file_index", 0, code?.source_file_index ?? null);
  check("code.file_offset", 0, code?.file_offset ?? null, 0, "0x100");
  check(
    "code.memory_sha256",
    sha256Hex(bytes),
    code?.sha256 ?? null,
    0,
    "0x100",
  );
  check(
    "code.address_space",
    observations.default_address_space,
    code?.address_space ?? null,
  );
};

const hexAddress = (value: bigint): string => `0x${value.toString(16)}`;

/** Verify a caller-supplied raw-binary mapping against measured Ghidra import facts. */
export const attestGhidraRawBinaryLoadImage = (
  snapshot: { readonly sha256: string; readonly bytes: number },
  target: Extract<BinaryTarget, { format: "raw-binary" }>,
  observations: NativeLoadImageObservation,
): Result<NativeLoadImage, string> => {
  if (snapshot.sha256 !== target.sha256)
    return err(
      "Ghidra raw-binary snapshot digest does not match the admitted target",
    );
  const { rawLoad } = target;
  const language = ghidraRawBinaryLanguage(target);
  const { baseAddress, entryPoint } = rawLoad;
  const base = BigInt(baseAddress);
  const last = hexAddress(base + BigInt(snapshot.bytes) - 1n);
  const { checks, check } = createLoadImageChecks();
  const source = observations.source_files[0];
  const fileMappings = observations.mappings.filter(
    (item) => item.source_file_index !== null,
  );
  const mapping = fileMappings[0];
  check("executable_format", "Raw Binary", observations.executable_format);
  check("language_id", language.languageId, observations.language_id);
  check(
    "compiler_spec_id",
    language.compilerSpecId,
    observations.compiler_spec_id,
  );
  // BinaryLoader's block base is independent of the Program image base.
  check("image_base", "0x0", observations.image_base);
  // A caller-selected language has no pinned space; its import check commits one.
  if (language.defaultAddressSpace !== undefined)
    check(
      "default_address_space",
      language.defaultAddressSpace,
      observations.default_address_space,
    );
  check("source_file_count", 1, observations.source_files.length);
  check("source_file_size", snapshot.bytes, source?.size ?? null);
  check("original_file_sha256", target.sha256, source?.original_sha256 ?? null);
  check("modified_file_sha256", target.sha256, source?.modified_sha256 ?? null);
  // Language-defined uninitialized zero page/stack blocks are observations, not file bytes.
  check("mapping_count", 1, fileMappings.length);
  check(
    "initialized_unbacked_mappings",
    0,
    observations.mappings.filter(
      (item) => item.initialized && item.source_file_index === null,
    ).length,
  );
  check("mapping.source_file_index", 0, mapping?.source_file_index ?? null);
  // Matching bytes alone do not establish the admitted default-space load.
  check("mapping.initialized", true, mapping?.initialized ?? null);
  check("mapping.loaded", true, mapping?.loaded ?? null);
  check("mapping.overlay", false, mapping?.overlay ?? null);
  check(
    "mapping.address_space",
    observations.default_address_space,
    mapping?.address_space ?? null,
  );
  check(
    "mapping.file_offset",
    0,
    mapping?.file_offset ?? null,
    0,
    mapping?.start ?? null,
  );
  check(
    "mapping.start",
    baseAddress,
    mapping?.start ?? null,
    0,
    mapping?.start ?? null,
  );
  check("mapping.end", last, mapping?.end ?? null, 0, mapping?.end ?? null);
  check(
    "mapping.length",
    snapshot.bytes,
    mapping?.length ?? null,
    0,
    mapping?.start ?? null,
  );
  check(
    "mapping.sha256",
    snapshot.sha256,
    mapping?.sha256 ?? null,
    0,
    mapping?.start ?? null,
  );
  check(
    "entry_point",
    entryPoint,
    observations.entry_points.find((entry) => entry === entryPoint) ?? null,
  );
  check("relocation_records", [], observations.relocations);
  if (ghidraRawProcessorLabels(rawLoad) !== undefined)
    // Processor-defined labels are not applied to a variant or
    // provider-language load, so the committed entry is the only external entry.
    check("entry_points", [entryPoint], [...observations.entry_points].sort());
  if (rawLoad.entryIsaMode !== undefined) {
    // The bridge reports the register committed for this import, not one chosen by language name.
    const context = GHIDRA_RAW_ENTRY_CONTEXT[rawLoad.entryIsaMode];
    check(
      `entry_context.${context.register}`,
      context.value,
      observations.entry_context
        .find((item) => item.address === entryPoint)
        ?.registers.find((register) => register.name === context.register)
        ?.value_hex ?? null,
    );
  }
  const status = checks.every((item) => item.matched) ? "verified" : "mismatch";
  const segments = [
    {
      name: "image",
      address: baseAddress,
      size: snapshot.bytes,
      backing: { kind: "source-range", source: 0, offset: 0 },
    },
  ];
  if (target.architecture === undefined)
    return ok(
      nativeLoadImageSchema.parse({
        status,
        layout: "segments",
        version: 2,
        format: "raw-binary",
        target_sha256: target.sha256,
        architecture: null,
        language_id: language.languageId,
        compiler_spec_id: language.compilerSpecId,
        file_bytes: snapshot.bytes,
        segments,
        entries: [{ address: entryPoint, ...RAW_CALLER_ENTRY }],
        observations,
        checks,
        limitations: [
          "Raw binary is a headerless interpretation explicitly selected by the caller, not format identification from file bytes.",
          "The caller selected the Ghidra language. REA did not check that it decodes this image.",
          "Verification covers complete original/modified source identity, initialized and loaded non-overlay file bytes in the language's default address space, the committed base and entry, and the import of the selected Ghidra language. File offset 0 is mapped at the base. No original executable bytes are changed.",
          "Verification requires the committed entry to be the only external entry.",
          "Mapping ends are inclusive; a mismatching digest identifies its source range, not the first differing byte.",
        ],
      }),
    );
  if (!isLegacyRawLoad(rawLoad))
    return ok(
      nativeLoadImageSchema.parse({
        status,
        layout: "segments",
        version: 1,
        format: "raw-binary",
        target_sha256: target.sha256,
        architecture: target.architecture,
        ...(rawLoad.architectureVariant === undefined
          ? {}
          : { architecture_variant: rawLoad.architectureVariant }),
        language_id: language.languageId,
        compiler_spec_id: language.compilerSpecId,
        file_bytes: snapshot.bytes,
        segments,
        entries: [
          {
            address: entryPoint,
            ...(rawLoad.entryIsaMode === undefined
              ? {}
              : { isa_mode: rawLoad.entryIsaMode }),
            ...rawEntryRoleAndBasis(rawLoad),
          },
        ],
        ...(rawLoad.entrySource.kind === "vector-table"
          ? {
              vector_table: {
                address: rawLoad.entrySource.address,
                initial_stack_pointer: rawLoad.entrySource.initialStackPointer,
                reset_vector: rawLoad.entrySource.resetVector,
              },
            }
          : {}),
        observations,
        checks,
        // What the load maps, labels and models, and where Reset came from,
        // are session limitations, which every result of the session carries.
        limitations: [
          "Raw binary is a headerless interpretation explicitly selected by the caller, not format identification from file bytes.",
          "Verification covers complete original/modified source identity, initialized and loaded non-overlay file bytes in the default address space, the committed base, entry and entry context, and the bound Ghidra language with its fixed byte order. File offset 0 is mapped at the base. No original executable bytes are changed.",
          "Verification requires the committed entry to be the only external entry.",
          "Mapping ends are inclusive; a mismatching digest identifies its source range, not the first differing byte.",
        ],
      }),
    );
  return ok(
    nativeLoadImageSchema.parse({
      status,
      format: "raw-binary",
      target_sha256: target.sha256,
      architecture: target.architecture,
      language_id: language.languageId,
      compiler_spec_id: language.compilerSpecId,
      base_address: baseAddress,
      file_bytes: snapshot.bytes,
      // Admission maps file offset 0 at the entry for this Evidence shape.
      entry: { address: entryPoint, file_offset: 0 },
      observations,
      checks,
      limitations: [
        "Raw binary is a headerless interpretation explicitly selected by the caller, not format identification from file bytes.",
        "Verification covers complete original/modified source identity, initialized and loaded non-overlay file bytes in the default address space, the caller-supplied entry, and the bound Ghidra language with its fixed byte order. File offset 0 is mapped at the entry address.",
        "Ghidra may report additional language-defined external entries outside the mapped image. They are preserved as observations; verification requires the caller-supplied entry and does not attest other entries.",
        "Language-defined uninitialized memory, such as 6502 zero page and stack, is preserved as observations but is not attested as file-backed bytes.",
        "Reset vectors, memory-mapped I/O, alternate-endian and Thumb-only variants, and runtime boot behavior are not modeled or verified. No original executable bytes are changed.",
        "Mapping ends are inclusive; a mismatching digest identifies its source range, not the first differing byte.",
      ],
    }),
  );
};
