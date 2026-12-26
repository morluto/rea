import {
  DELPHI_MAP_OPERATION,
  delphiMapSchema,
  inspectDelphiMapInputSchema,
} from "../../domain/native/delphiMap.js";
import {
  inspectUniffiLibraryInputSchema,
  uniffiLibrarySchema,
} from "../../domain/native/uniffiLibrary.js";
import { uniffiLibrarySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/uniffiLibrarySummarySchema.js";
import {
  inspectDevicetreeInputSchema,
  devicetreeSchema,
} from "../../domain/firmware/devicetree.js";
import { binaryLayoutSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/binaryLayoutSummarySchema.js";
import { devicetreeSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/devicetreeSummarySchema.js";
import { espNvsSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/espNvsSummarySchema.js";
import { firmwareMmioSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/firmwareMmioSummarySchema.js";
import { firmwareVectorTableSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/firmwareVectorTableSummarySchema.js";
import {
  firmwareMmioReportSchema,
  inspectFirmwareMmioInputSchema,
} from "../../domain/firmware/firmwareMmio.js";
import { elfDependenciesSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/elfDependenciesSummarySchema.js";
import { nativeExportsSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/nativeExportsSummarySchema.js";
import { peImportsSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/peImportsSummarySchema.js";
import { peResourcesSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/peResourcesSummarySchema.js";
import {
  peLoadConfigSchema,
  inspectPeLoadConfigInputSchema,
} from "../../domain/native/peLoadConfig.js";
import {
  peUnwindRangesSchema,
  inspectPeUnwindRangesInputSchema,
} from "../../domain/native/peUnwindRanges.js";
import {
  inspectMachoFunctionStartsInputSchema,
  machoFunctionStartsSchema,
} from "../../domain/native/machoFunctionStarts.js";
import {
  binaryHardeningSchema,
  inspectBinaryHardeningInputSchema,
} from "../../domain/native/binaryHardening.js";
import {
  identifyNativeToolchainInputSchema,
  nativeToolchainSchema,
} from "../../domain/native/nativeToolchain.js";
import {
  delphiBinarySchema,
  inspectDelphiBinaryInputSchema,
} from "../../domain/native/delphiBinary.js";
import { delphiBinarySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/delphiBinarySummarySchema.js";
import { inspectByteEntropyInputSchema } from "../../domain/native/byteEntropy.js";
import { byteEntropyOutputSchema } from "./byteEntropyOutputSchema.js";
import { inspectFileStringsInputSchema } from "../../domain/native/fileStrings.js";
import { fileStringsOutputSchema } from "./fileStringsOutputSchema.js";
import {
  inspectPeOverlayInputSchema,
  peOverlaySchema,
} from "../../domain/native/peOverlay.js";
import {
  inspectRecordedCrashInputSchema,
  recordedCrashSchema,
} from "../../domain/native/recordedCrash.js";
import {
  inspectBinaryLayoutInputSchema,
  binaryLayoutSchema,
} from "../../domain/native/binaryLayout.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import {
  inspectNativeExportsInputSchema,
  nativeExportsSchema,
} from "../../domain/native/nativeExports.js";
import type { ToolContract } from "../toolContractTypes.js";
import {
  toolContractMetadata,
  evidenceEffects,
  toolEffects,
} from "../toolEffects.js";
import {
  inspectProvisioningProfileInputSchema,
  provisioningProfileReportSchema,
} from "../../domain/apple/provisioningProfile.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import {
  inspectPeResourcesInputSchema,
  peResourcesSchema,
} from "../../domain/native/peResources.js";
import {
  inspectWindowsMinidumpInputSchema,
  windowsMinidumpSchema,
} from "../../domain/native/windowsMinidump.js";
import {
  inspectPeCertificatesInputSchema,
  peCertificatesSchema,
} from "../../domain/native/peCertificates.js";
import {
  inspectPeImportsInputSchema,
  peImportsSchema,
} from "../../domain/native/peImports.js";
import {
  inspectElfNotesInputSchema,
  elfNotesSchema,
} from "../../domain/native/elfNotes.js";
import {
  inspectDwarfUnitsInputSchema,
  dwarfUnitsSchema,
} from "../../domain/native/dwarfUnits.js";
import {
  inspectElfDebugLinkInputSchema,
  elfDebugLinkSchema,
} from "../../domain/native/elfDebugLink.js";
import {
  inspectNativeInitializersInputSchema,
  nativeInitializersSchema,
} from "../../domain/native/nativeInitializers.js";
import {
  inspectElfUnwindRangesInputSchema,
  elfUnwindRangesSchema,
} from "../../domain/native/elfUnwindRanges.js";
import {
  inspectAppleIpsInputSchema,
  appleIpsSchema,
} from "../../domain/native/appleIps.js";
import {
  inspectKernelModuleInputSchema,
  kernelModuleSchema,
} from "../../domain/native/kernelModule.js";
import {
  inspectElfDependenciesInputSchema,
  elfDependenciesSchema,
} from "../../domain/native/elfDependencies.js";
import {
  inspectKernelBuildConfigInputSchema,
  kernelBuildConfigSchema,
} from "../../domain/native/kernelBuildConfig.js";
import {
  inspectWindowsShortcutInputSchema,
  windowsShortcutSchema,
} from "../../domain/native/windowsShortcut.js";
import {
  espNvsReportSchema,
  inspectEspNvsInputSchema,
} from "../../domain/firmware/espNvs.js";
import {
  firmwareArchitectureCandidatesSchema,
  inspectFirmwareArchitectureCandidatesInputSchema,
} from "../../domain/firmware/firmwareArchitectureCandidates.js";
import {
  firmwareVectorTableSchema,
  inspectFirmwareVectorTableInputSchema,
} from "../../domain/firmware/firmwareVectorTable.js";

export const inspectBinaryLayoutRequestSchema =
  inspectBinaryLayoutInputSchema.extend({ detail: analysisDetailSchema });

export const inspectNativeExportsRequestSchema =
  inspectNativeExportsInputSchema.extend({ detail: analysisDetailSchema });

export const inspectElfDependenciesRequestSchema =
  inspectElfDependenciesInputSchema.extend({ detail: analysisDetailSchema });

export const inspectByteEntropyRequestSchema =
  inspectByteEntropyInputSchema.extend({ detail: analysisDetailSchema });

export const inspectFileStringsRequestSchema =
  inspectFileStringsInputSchema.extend({ detail: analysisDetailSchema });

export const FIRMWARE_VECTOR_TABLE_DESCRIPTION =
  "Decode an ARM M-profile, ARM A/R, RISC-V mtvec, Atmel AVR, or Motorola 68000 interrupt/exception vector table from local firmware without opening a session or executing code. AVR base, slot and target addresses are in bytes.";

export const BINARY_DIAGNOSTICS_TOOL_CONTRACTS = [
  {
    name: "inspect_devicetree",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_devicetree", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect an explicit local flattened devicetree blob (FDT v16, v17 and later versions backwards compatible with v17) without execution or external tools. Returns validated header, memory reservations, full node/property tree with bounded raw hex, derived standard strings, cells and parent-sized reg tuples, aliases and selected single-cell phandle references with unresolved targets. Binding-specific arrays, overlays and runtime hardware remain unknown. Malformed structure or exhausted named budgets fails without partial success. Omitted detail follows the agent result budget when the session retains Evidence and offers inspect_analysis_view, with a summary or a paging call above the budget. detail complete requests full inline delivery subject to the transport limit. Explicit summary retains complete Evidence for inspect_analysis_view kind devicetree, collections nodes, properties (requires exact path), reservations and references, with offset/limit pagination.",
    inputSchema: inspectDevicetreeInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      devicetreeSchema,
      devicetreeSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect a firmware hardware description",
        input: { path: "/artifacts/board.dtb", detail: "summary" },
      },
    ],
  },
  {
    name: "inspect_pe_load_config",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_pe_load_config", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect PE32/PE32+ TLS callbacks and sized load configuration without executing the image. Returns callback VA/RVA/file offsets and sections, security cookie, SafeSEH (PE32), CFG flags and table pointers/counts, EH continuation and XFG fields. Flag-derived mitigation claims are labeled inferred. Absent directories are null; malformed structures and exhausted budgets fail without partial success. Reads a stable local regular file without a disassembler.",
    inputSchema: inspectPeLoadConfigInputSchema,
    outputSchema: evidenceResultOf(peLoadConfigSchema),
    examples: [
      {
        title: "Inspect PE TLS callbacks and load configuration",
        input: { path: "/artifacts/program" },
      },
    ],
  },
  {
    name: "inspect_pe_overlay",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_pe_overlay", evidenceEffects),
    kind: "native-provider",
    description:
      "Report the overlay appended after a PE32/PE32+ image without executing it. Image end is the maximum of SizeOfHeaders and every contributing section's declared PointerToRawData plus SizeOfRawData; each section also records its loader-rounded pointer, which does not shorten that end. Zero-size and uninitialized sections are listed and do not extend that end. present is false when no bytes follow the image. A security directory that passes extent checks and lies inside the overlay is split into certificate_table and other ranges. Each other range has its offset, size, SHA-256, a fixed 4096-byte Shannon entropy sample, the first 16 bytes, and a leading format when a bounded content probe identifies one. Packers are not identified, signatures are not verified, and section slack is not treated as overlay. Reads one stable local regular file.",
    inputSchema: inspectPeOverlayInputSchema,
    outputSchema: evidenceResultOf(peOverlaySchema),
    examples: [
      {
        title: "Report the overlay appended after a PE image",
        input: { path: "/artifacts/program" },
      },
    ],
  },
  {
    name: "inspect_binary_hardening",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_binary_hardening", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect static hardening declarations in a local ELF, PE or Mach-O, including every universal slice. Reports PIE/ASLR, NX, RELRO, stack-protector/FORTIFY signs, control-flow flags and stripped state with supporting header/import facts. Missing signs may be unknown, especially for static/stripped images. Signature presence does not establish validity; use inspect_signature for Mach-O hardened runtime. No target execution or exploitability claim. Malformed headers/budgets may fail; limited symbol/property-note reads retain header facts and mark affected rows unknown.",
    inputSchema: inspectBinaryHardeningInputSchema,
    outputSchema: evidenceResultOf(binaryHardeningSchema),
    examples: [
      {
        title: "Inspect binary hardening",
        input: { path: "/artifacts/program" },
      },
    ],
  },

  {
    name: "inspect_native_initializers",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_native_initializers", evidenceEffects),
    kind: "native-provider",
    description:
      "List declared initializer/finalizer functions in a local ELF32/64 or selected Mach-O slice without execution. Returns paged slots and resolved target addresses/file offsets, sections, exact symbols and resolution basis from dynamic tags, constructor sections, relocations and fixups. Unestablished slots remain unresolved, never treated as stored zero targets. Missing declarations do not prove no code runs before main.",
    inputSchema: inspectNativeInitializersInputSchema,
    outputSchema: evidenceResultOf(nativeInitializersSchema),
    examples: [
      {
        title: "List ELF or Mach-O static constructors and finalizers",
        input: { path: "/artifacts/program" },
      },
    ],
  },

  {
    name: "inspect_elf_notes",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_elf_notes", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect one explicit local ELF32/ELF64 image's PT_NOTE program headers and SHT_NOTE sections without executing it or opening a disassembler. Returns note-table file ranges, owners, types, descriptor SHA-256 and hex previews, plus GNU build-id, ABI-tag and gold-version fields, Linux CORE process, mapping, signal, and auxv notes, Android .note.android.ident API-level and NDK version/build fields, and unverified FDO packaging and dlopen declarations when those descriptors match. A missing table is observed absence of those declarations, not proof the image never carried notes in another container. Reads a stable regular file. Malformed ELF structure and exhausted table-walk budgets return no partial success. An invalid or over-budget FDO descriptor retains raw note evidence with a decoding issue. Portable on supported Node hosts; no debug package or catalog is required.",
    inputSchema: inspectElfNotesInputSchema,
    outputSchema: evidenceResultOf(elfNotesSchema),
    examples: [
      {
        title: "Inspect ELF note tables",
        input: { path: "/artifacts/program" },
      },
    ],
  },
  {
    name: "inspect_dwarf_units",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_dwarf_units", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect DWARF 2 through 5 compile-unit headers and the unit DIE in one explicit local ELF, Mach-O, or PE image without executing the image or opening a disassembler. Reads .debug_info, .debug_abbrev, .debug_str, .debug_line_str, and .debug_str_offsets, including compressed ELF sections. Returns name, comp_dir, producer, language, and dwo_name with file offsets, paged by offset and limit. A unit that cannot be framed, or a declared .debug_info that was not read, gives partial coverage. Absent .debug_info applies to this file only and does not establish that a separate debug file is absent. Child DIEs, types, line tables, and location expressions are not read. A .dSYM bundle is not opened; pass the DWARF file inside it. Universal Mach-O requires architecture.",
    inputSchema: inspectDwarfUnitsInputSchema,
    outputSchema: evidenceResultOf(dwarfUnitsSchema),
    examples: [
      {
        title: "Inspect DWARF compile units",
        input: { path: "/artifacts/program" },
      },
    ],
  },
  {
    name: DELPHI_MAP_OPERATION,
    availability: "standalone",
    cli: true,
    ...toolContractMetadata(DELPHI_MAP_OPERATION, evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect recorded public symbols, source lines, or detailed segments in one explicit local UTF-8 RAD Studio-style MAP. Select collection publics (default), lines, or segments. Filter by exact hexadecimal segment:offset with address, or by exact case-sensitive symbol in publics. Public pages retain aliases and provenance from both tables. Segment rows retain the recorded start, hexadecimal length, class, name, group, module and attributes. Malformed rows give partial coverage. If the selected table is absent, page.table_present is false. Executable association and address conversion require separate evidence.",
    inputSchema: inspectDelphiMapInputSchema,
    outputSchema: evidenceResultOf(delphiMapSchema),
    examples: [
      {
        title: "Look up publics at a recorded MAP address",
        input: { path: "/artifacts/program.map", address: "0001:00001000" },
      },
    ],
  },
  {
    name: "identify_native_toolchain",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("identify_native_toolchain", evidenceEffects),
    kind: "native-provider",
    description:
      "Identify whether a local ELF, PE or Mach-O image was built by Nim, Zig, Haskell (GHC), OCaml, D or Fortran (gfortran, Intel or LLVM Flang), including stripped images without DWARF, without executing it or needing the compiler. Searches up to max_scan_bytes of the image, data sections before code, for listed runtime symbol names, runtime messages, mangled names, source paths and producer strings, and returns each observed marker with file offset, section or segment, and matched text. The verdict is derived from those markers only: a language needs two distinct markers, one strong; more than one supported language, too few markers, or none is unknown. A version is reported only when a marker states it. examined_bytes, partial coverage and stopped_by show what was searched and which of max_scan_bytes or max_version_bytes stopped it. Universal Mach-O requires architecture. Go and Rust use inspect_go_binary and inspect_rust_binary; DWARF producers use inspect_dwarf_units.",
    inputSchema: identifyNativeToolchainInputSchema,
    outputSchema: evidenceResultOf(nativeToolchainSchema),
    examples: [
      {
        title: "Identify the toolchain of a stripped executable",
        input: { path: "/artifacts/program" },
      },
    ],
  },
  {
    name: "inspect_delphi_binary",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_delphi_binary", evidenceEffects),
    kind: "native-provider",
    description:
      "Identify a Delphi or C++Builder PE executable or DLL and read its classes and forms without executing it. Decodes the PACKAGEINFO resource (module type, producer, required packages and contained units) and reports DVCLAL. Finds class VMTs by their self-pointer under the Delphi 3-2007 and 2009+ Win32 and XE2+ Win64 layouts and reports each validated class with name, VMT RVA and file offset, instance size, parent, RTTI unit, published methods (name and RVA) and published fields; a layout that does not validate is not reported. Decodes each binary TPF0 form in RT_RCDATA into a flat object tree with class and component names, typed property values, collection items and event handlers bound to the form class's published methods. The verdict is identified only from PACKAGEINFO or validated VMTs, because Free Pascal/Lazarus also writes TPF0 forms. max_classes, max_form_objects and max_form_properties stop work and report coverage; max_file_bytes bounds bytes read. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary; inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectDelphiBinaryInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      delphiBinarySchema,
      delphiBinarySummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Read the classes and forms of a Delphi executable",
        input: { path: "/artifacts/app.exe" },
      },
    ],
  },
  {
    name: "inspect_elf_debug_link",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_elf_debug_link", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect one explicit local ELF32/ELF64 image for separate debug-file linkage without executing it or opening a disassembler. Returns .gnu_debuglink file name and CRC32, .gnu_debugaltlink file name and build-id, the GNU build-id, conventional lookup path strings, and .gnu_debugdata presence, file offset, and size. An optional candidate_path verifies that one caller-selected file by debuglink CRC32 and build-id equality. The verdict is matches, does_not_match, or cannot_verify. Lookup paths are not opened. The xz MiniDebugInfo payload is not decoded. A missing section is observed absence only when section names are complete, not proof the image never carried that linkage. Reads stable regular files; malformed ELF headers and exhausted note budgets return no partial success. Portable on supported Node hosts.",
    inputSchema: inspectElfDebugLinkInputSchema,
    outputSchema: evidenceResultOf(elfDebugLinkSchema),
    examples: [
      {
        title: "Inspect ELF separate debug-file linkage",
        input: { path: "/artifacts/program" },
      },
      {
        title: "Verify one caller-selected debug file",
        input: {
          path: "/artifacts/program",
          candidate_path: "/artifacts/program.debug",
        },
      },
    ],
  },
  {
    name: "inspect_elf_unwind_ranges",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_elf_unwind_ranges", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect ELF32/64 .eh_frame and .eh_frame_hdr for paged FDE function ranges, associated CIE facts, LSDA/personality pointers, symbol matches and search-table agreement. No execution or disassembler. Missing unwind declarations do not prove no functions; truncated records remain incomplete. .debug_frame is detected but not decoded, CFA instructions are not evaluated, and indirect EH pointers are not dereferenced. Malformed headers or exhausted CIE/FDE budgets fail without partial success.",
    inputSchema: inspectElfUnwindRangesInputSchema,
    outputSchema: evidenceResultOf(elfUnwindRangesSchema),
    examples: [
      {
        title: "List function ranges from ELF unwind tables",
        input: { path: "/artifacts/program" },
      },
    ],
  },
  {
    name: "inspect_pe_unwind_ranges",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_pe_unwind_ranges", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect the x64 PE exception directory (.pdata RUNTIME_FUNCTION entries): paged function begin/end/unwind RVAs, whether each entry starts a function or is a chained fragment of another, and each chain's parent and primary entry. Counts cover every entry; malformed, unsorted, overlapping or unreadable entries are flagged. Leaf functions have no entry, so a missing entry does not prove no function starts there. No execution or disassembler; other machines report unsupported_machine.",
    inputSchema: inspectPeUnwindRangesInputSchema,
    outputSchema: evidenceResultOf(peUnwindRangesSchema),
    examples: [
      {
        title: "Count primary x64 function entries and chained fragments",
        input: { path: "/artifacts/program.exe", limit: 0 },
      },
    ],
  },
  {
    name: "inspect_macho_function_starts",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_macho_function_starts", evidenceEffects),
    kind: "native-provider",
    description:
      "Decode LC_FUNCTION_STARTS and LC_DATA_IN_CODE for one thin Mach-O or one selected universal slice: paged function-start VM addresses and data-in-code entries (offset, length, kind, owning start). Counts cover every entry. Duplicate commands, tables outside __LINKEDIT, truncated ULEB128, non-monotonic or out-of-text addresses, and data-in-code entries that leave their section are limitations. A missing command is observed absence. No execution or disassembler. A universal file requires architecture. A table larger than max_entries fails without partial success.",
    inputSchema: inspectMachoFunctionStartsInputSchema,
    outputSchema: evidenceResultOf(machoFunctionStartsSchema),
    examples: [
      {
        title: "List Mach-O function starts and data-in-code entries",
        input: { path: "/artifacts/program" },
      },
      {
        title: "Count starts in one universal slice",
        input: { path: "/artifacts/program", architecture: "arm64", limit: 0 },
      },
    ],
  },
  {
    name: "inspect_apple_ips",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_apple_ips", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect a local Apple .ips crash report for process, exception/termination, thread, image and lossless register facts with deterministic classification. Crash parsing supports bug_type string 309; other types, including 288 stackshots, return no crash result. join_path derives static addresses only when image UUID and architecture match a Mach-O slice; it does not symbolicate or read dSYMs. Missing/truncated bodies fail without partial success. No target execution, atos, disassembler or Xcode required.",
    inputSchema: inspectAppleIpsInputSchema,
    outputSchema: evidenceResultOf(appleIpsSchema),
    examples: [
      {
        title: "Inspect an Apple .ips crash report",
        input: { path: "/artifacts/app.ips" },
      },
      {
        title: "Join report frames to the crashed Mach-O",
        input: {
          path: "/artifacts/app.ips",
          join_path: "/artifacts/App.app/Contents/MacOS/App",
        },
      },
    ],
  },
  {
    name: "inspect_provisioning_profile",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_provisioning_profile", evidenceEffects),
    kind: "native-provider",
    description:
      "Decode an Apple provisioning profile (.mobileprovision, .provisionprofile) on any OS: signer, expiry, devices, developer certificates, entitlement allowlist, likely distribution, and whether its property list matches DER-Encoded-Profile. Select an app bundle directory or IPA to also compare the entitlements in the executable's signature with the allowlist; a bundle without a profile returns profile null. For an IPA with extensions, bundle_path selects another bundle. Certificates and signatures are reported, not verified. No target execution or Xcode required.",
    inputSchema: inspectProvisioningProfileInputSchema,
    outputSchema: evidenceResultOf(provisioningProfileReportSchema),
    examples: [
      {
        title: "Compare an app's entitlements with its profile",
        input: { path: "/artifacts/App.app" },
      },
      {
        title: "Decode an extension's profile in an IPA",
        input: {
          path: "/artifacts/App.ipa",
          bundle_path: "Payload/App.app/PlugIns/Widget.appex",
        },
      },
    ],
  },
  {
    name: "inspect_kernel_module",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_kernel_module", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect an uncompressed local ELF32/64 ET_REL Linux kernel module for ordered .modinfo entries, classic __versions and CONFIG_EXTENDED_MODVERSIONS (__version_ext_names/__version_ext_crcs) CRCs, __ksymtab_strings and raw __kcrctab/__kcrctab_gpl section ranges/digests with unproven layout, module/init/exit section facts and appended signature ranges/digests. No execution, struct module decoding, struct kernel_symbol PREL32/pointer relocation resolution or certificate validation. Missing known sections describe this image only. gzip/xz/zstd require external decompression; extract_artifact does not decode those module containers. Malformed headers or exhausted entry budgets fail without partial success. Portable on supported Node hosts.",
    inputSchema: inspectKernelModuleInputSchema,
    outputSchema: evidenceResultOf(kernelModuleSchema),
    examples: [
      {
        title:
          "Inspect Linux kernel module license, vermagic, and dependencies",
        input: { path: "/artifacts/demo.ko" },
      },
    ],
  },
  {
    name: "inspect_elf_dependencies",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_elf_dependencies", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect one explicit local ELF32/ELF64 ET_EXEC or ET_DYN image's load-time dynamic dependencies without executing it, invoking the dynamic loader, or opening a disassembler. Returns ordered DT_NEEDED libraries (duplicates preserved), DT_SONAME, DT_RPATH and DT_RUNPATH as written including $ORIGIN/$LIB/$PLATFORM tokens, decoded DT_FLAGS and DT_FLAGS_1, PT_INTERP, GNU version requirements and definitions, derived per-namespace version maxima, and undefined .dynsym imports joined to library@version when known. A missing PT_DYNAMIC is an observed empty inventory. Relocatable objects use inspect_kernel_module; core dumps use inspect_recorded_crash. Reads a stable regular file; cyclic version chains and exhausted named budgets return no partial success. Unreadable strings or missing tables are reported as partial coverage with issues; complete coverage never retains issues. Omitted detail uses the agent result budget and can return a retained summary. Detail complete requests the full Evidence inline. Select detail summary to retain complete Evidence and return identity, counts and source coverage. Query inspect_analysis_view kind elf-dependencies, collection needed, versions, definitions, maxima or imports, with exact names, name_prefixes, original indices, fields and matching-row pagination (coverage.total counts every match); collection issues takes original indices and pagination only. Portable on supported Node hosts.",
    inputSchema: inspectElfDependenciesRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      elfDependenciesSchema,
      elfDependenciesSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect ELF needed libraries and required symbol versions",
        input: { path: "/artifacts/program" },
      },
    ],
  },
  {
    name: "inspect_kernel_build_config",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_kernel_build_config", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect a local Linux kernel image (vmlinux, raw arm64 Image, x86 bzImage/zImage or configs.ko) for the version/builder/compiler banner and embedded CONFIG_IKCONFIG. Returns config digest/count and paged, optionally exact-name-filtered CONFIG_* values. Only validated marker-framed gzip config is accepted; a literal marker is insufficient. Supported gzip bzImage payloads are searched; other compressed payloads require external decompression. Truncation is incomplete, not absence; budget exhaustion fails without partial success. No target execution or external tools.",
    inputSchema: inspectKernelBuildConfigInputSchema,
    outputSchema: evidenceResultOf(kernelBuildConfigSchema),
    examples: [
      {
        title: "Read a kernel image's version banner and embedded build config",
        input: { path: "/artifacts/vmlinux" },
      },
      {
        title: "Check one security option in an embedded kernel config",
        input: {
          path: "/artifacts/bzImage",
          name: "CONFIG_SECURITY_SELINUX",
        },
      },
    ],
  },
  {
    name: "inspect_byte_entropy",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_byte_entropy", evidenceEffects),
    kind: "native-provider",
    description:
      'Inspect Shannon byte entropy for one explicit local file offline, without execution, extraction or external tools. Returns file-wide SHA-256 and entropy, fixed-block entropy for an optional offset/length window, and adjacent high (>=7.2) and low (<=1.0) runs with exact file offsets. Block size is a power of two from 256 to 65536 (default 4096). Complete Evidence has one row per selected block; omitted detail returns it only within the agent result budget and otherwise the retained summary: file entropy, block and run counts, the first 64 runs in offset order and the ten longest. inspect_analysis_view view {kind:"byte-entropy",collection:"blocks" or "runs",offset,limit} pages the retained series by index. The selected window is limited to 32,768 output blocks. Entropy cannot distinguish compression from encryption. The entire file is read even for a window.',
    inputSchema: inspectByteEntropyRequestSchema,
    outputSchema: byteEntropyOutputSchema,
    examples: [
      {
        title: "Profile firmware bytes before extraction",
        input: { path: "/artifacts/firmware.bin" },
      },
      {
        title: "Summarize a selected byte window",
        input: {
          path: "/artifacts/firmware.bin",
          offset: 4096,
          length: 65536,
          block_size: 4096,
          detail: "summary",
        },
      },
    ],
  },
  {
    name: "inspect_file_strings",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_file_strings", evidenceEffects),
    kind: "native-provider",
    description:
      'List printable strings in one explicit local file offline, in any format, without a provider session, execution or external tools. Returns file-wide SHA-256 and each string with its file offset, byte length, encoding and character count, for an optional offset/length window. Encodings: utf-8 (ASCII included), utf-16le and utf-16be (default utf-8 and utf-16le); UTF-16 is scanned at both byte alignments and admits only printable Latin-1 code units. Decoding is strict: an ill-formed sequence ends a string and nothing is replaced. min_length counts characters (default 4). A value keeps at most 256 characters. Complete Evidence has one row per string; omitted detail returns it only within the agent result budget and otherwise the retained summary: string count per encoding and the first 64 strings. inspect_analysis_view view {kind:"file-strings",offset,limit} pages the retained strings by index. A window is limited to 32,768 strings; the refusal names a window length that fits. The entire file is read even for a window. Use list_strings for analyzed binaries with cross-references.',
    inputSchema: inspectFileStringsRequestSchema,
    outputSchema: fileStringsOutputSchema,
    examples: [
      {
        title: "List strings in an unrecognized file",
        input: { path: "/artifacts/unknown.dat" },
      },
      {
        title: "Read longer UTF-16LE strings in a header window",
        input: {
          path: "/artifacts/program.ex5",
          encodings: ["utf-16le"],
          min_length: 6,
          offset: 0,
          length: 4096,
        },
      },
    ],
  },
  {
    name: "inspect_pe_certificates",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_pe_certificates", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect a local PE32/PE32+ certificate directory without executing it or verifying signatures. Returns WIN_CERTIFICATE ranges/types/digests and structurally decoded PKCS#7 signer, algorithm and X.509 identity fields when present. Missing directory does not establish globally unsigned status. Authenticode digest coverage, trust chains and timestamp validity remain unobserved. Malformed/truncated structures and unsupported PKCS#7 signed-data shapes fail without partial success. No Windows SDK or disassembler required.",
    inputSchema: inspectPeCertificatesInputSchema,
    outputSchema: evidenceResultOf(peCertificatesSchema),
    examples: [
      {
        title: "Inspect PE Authenticode certificate identities",
        input: { path: "/artifacts/application.exe" },
      },
    ],
  },
  {
    name: "inspect_pe_imports",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_pe_imports", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect local PE32/PE32+ standard and delay-load imports without execution. Returns DLL/named/ordinal imports, ILT/IAT RVAs, descriptors and a pefile-compatible standard-table import hash only when its row sequence is complete and comparable. Missing declarations do not establish no API use; loaded IAT, bound snapshots and forward resolution remain unknown. Unreadable names/thunks or missing tables yield partial coverage; malformed headers or exhausted budgets fail. No Windows SDK or disassembler required. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary of image identity, imphash, coverage and one name/function-count/delay-load row per DLL; inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectPeImportsInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      peImportsSchema,
      peImportsSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect PE import and delay-load identities",
        input: { path: "/artifacts/application.exe" },
      },
    ],
  },
  {
    name: "inspect_windows_shortcut",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_windows_shortcut", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect a local Windows Shell Link (.lnk) without resolving or executing its target, COM, or network access. Returns header/time/display facts, target-ID/link-info paths, arguments, working directory/icon and ExtraData observations, with raw hashes for unknown structures. Tracker and behavioral observations are derived. Malformed structures, odd Unicode lengths or exhausted budgets return typed failures or explicitly partial coverage with the failing offset. No Windows SDK required.",
    inputSchema: inspectWindowsShortcutInputSchema,
    outputSchema: evidenceResultOf(windowsShortcutSchema),
    examples: [
      {
        title: "Inspect a Windows Shell Link shortcut",
        input: { path: "/artifacts/shortcut.lnk" },
      },
    ],
  },
  {
    name: "inspect_uniffi_library",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_uniffi_library", evidenceEffects),
    kind: "native-provider",
    description:
      "Recover the interface a Rust library exposes through UniFFI from its PE or ELF exports, without loading or calling it. Groups the UniFFI scaffolding symbols by namespace into objects (named by their free and clone functions) with constructors and methods, free functions and callback interfaces, and reads the contract version and each item's API checksum from function bodies that only return that constant (x86, x86-64, arm64). NAMESPACE and UDL_FILE metadata buffers are decoded; other metadata kinds are listed by kind code. Argument and return types are not recovered. A method that two object names could own is listed under the longer one and counted as a limitation. Unsupported formats and exhausted budgets fail without partial success. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained per-namespace counts; inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectUniffiLibraryInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      uniffiLibrarySchema,
      uniffiLibrarySummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Recover a UniFFI library's objects, methods and checksums",
        input: { path: "/artifacts/app_core.dll" },
      },
    ],
  },
  {
    name: "inspect_pe_resources",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_pe_resources", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect a local PE32/PE32+ resource tree without execution: type/name/language identities, empty branches, UTF-16 names, payload RVA/file ranges/digests and static group-icon candidates. Language fallback, image decoding and actual UI loading remain unknown. Malformed/ambiguous mappings, non-identical overlaps or exhausted budgets fail without partial success. No Windows SDK or disassembler required. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary of image identity, coverage, directory/resource/icon-group counts and resource counts by type and language; inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectPeResourcesInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      peResourcesSchema,
      peResourcesSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect PE resource identities and icon relationships",
        input: { path: "/artifacts/application.exe" },
      },
    ],
  },
  {
    name: "inspect_windows_minidump",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_windows_minidump", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect one supplied Windows minidump (MDMP) file without launching, attaching to or controlling any process and without symbol or module download. Returns original header and stream-directory identity with validated RVA/size ranges, SystemInfo, recorded threads with AMD64 integer register contexts, exception code/address/parameters, recorded module descriptors/names and present MemoryList/Memory64List ranges inline with SHA-256 Evidence. Historical thread IDs and module paths are recorded metadata, not current process or file identity; undescribed memory and uninterpreted streams remain unknown. Truncated, overlapping, duplicate or incomplete streams and exhausted budgets return no partial success. Portable on supported Node hosts; no debugger or Windows SDK required.",
    inputSchema: inspectWindowsMinidumpInputSchema,
    outputSchema: evidenceResultOf(windowsMinidumpSchema),
    examples: [
      {
        title: "Inspect recorded minidump threads, exception and modules",
        input: { path: "/artifacts/crash.dmp" },
      },
    ],
  },
  {
    name: "inspect_native_exports",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_native_exports", evidenceEffects),
    kind: "native-provider",
    description:
      "Inspect PE/ELF exports without execution or an analysis engine; use inspect_macho for Mach-O. Returns named/ordinal/forwarded PE exports (ordinal, RVA, address) or defined ELF dynamic symbols with binding/type/version, preserving aliases, hidden versions and raw-name qualifications. Without SHT_DYNSYM, ELF uses PT_DYNAMIC with DT_HASH or DT_GNU_HASH; an indeterminate symbol count is unsupported. Readable fallback version indices and hidden flags are retained; unresolved version names or unreadable entries make coverage partial. An empty complete inventory means no declared exports. detail summary retains full Evidence for inspect_analysis_view kind native-exports, collection exports/issues, with exact names, name_prefixes, indices, fields and paging; coverage.total counts every match, so limit 1 returns a count. source_index is parent-scoped.",
    inputSchema: inspectNativeExportsRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      nativeExportsSchema,
      nativeExportsSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "List a native library's exports",
        input: { path: "/artifacts/native/libexample.so" },
      },
    ],
  },
  {
    name: "inspect_binary_layout",
    availability: { host: "binaryLayout" },
    cli: true,
    ...toolContractMetadata(
      "inspect_binary_layout",
      toolEffects({
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Inspect static ELF section/segment, symbol, relocation, linkage and mitigation facts with artifact SHA-256 Evidence, without launching the image. Linux x64 requires caller-supplied pwntools 4.15.0/pyelftools 0.33/Unicorn 2.1.2; supports ELF64 x86-64/little-endian AArch64 and ELF32 i386/little-endian ARM/little- or big-endian MIPS. Unicorn may emulate PLT instructions for derived maps. Runtime addresses/paths and complete relocation/GOT/PLT discovery remain unknown; RELR per-word locations/addends can be unknown. detail summary retains full Evidence for layout section/symbol/mitigation/linkage views. pwntools_timeout_ms bounds each command independently of producer_limits and inherited OS limits. Unsupported, malformed or oversized inputs fail without partial success.",
    inputSchema: inspectBinaryLayoutRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      binaryLayoutSchema,
      binaryLayoutSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect ELF linked and file layout",
        input: { path: "/artifacts/application.elf" },
      },
      {
        title: "Retain the complete layout and return its summary view",
        input: { path: "/artifacts/application.elf", detail: "summary" },
      },
    ],
  },
  {
    name: "inspect_recorded_crash",
    availability: { host: "recordedCrash" },
    cli: true,
    ...toolContractMetadata(
      "inspect_recorded_crash",
      toolEffects({
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Inspect a saved Linux ELF64 little-endian amd64/AArch64 core without launching its target or attaching to a live PID. Returns recorded segments, raw notes/ranges, thread registers and SIGINFO as digest-bound Evidence. Historical PIDs do not establish current identity; note coverage and signal/thread joins remain unknown. Optional caller-configured GDB/pwndbg adds core-only mapping candidates from the same snapshot; zero flags mean unknown permissions. Linux x64 requires the documented pwntools profile, with optional pwndbg 2026.09.15. No implicit executable/library pairing, command language or installation. pwntools_timeout_ms and producer_limits control independent per-command budgets; malformed or oversized input fails without partial success.",
    inputSchema: inspectRecordedCrashInputSchema,
    outputSchema: evidenceResultOf(recordedCrashSchema),
    examples: [
      {
        title: "Inspect recorded registers and signal evidence",
        input: { path: "/artifacts/crash.core" },
      },
      {
        title: "Add core-only debugger mapping candidates",
        input: {
          path: "/artifacts/crash.core",
          include_debugger_context: true,
        },
      },
    ],
  },
  {
    name: "inspect_esp_nvs",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_esp_nvs", evidenceEffects),
    kind: "native-provider",
    description:
      "Decode an ESP-IDF v1/v2 Non-Volatile Storage (NVS) flash partition or a 4096-byte aligned slice of a raw ESP flash dump without executing code or decrypting keys. Verifies page-header, item-header, and variable-payload IEEE CRC32 checksums (seeded with 0xFFFFFFFF), reconstructs namespace tables, primitive integers (u8..u64, i8..i64), UTF-8 strings (sz), v1 single-page blobs, and v2 multi-chunk BLOB_IDX/BLOB_DATA records, recovers slot-by-slot past damaged item headers, and flags corrupt or XTS-AES encrypted pages explicitly. Complete detail returns decoded entries inline, up to max_entries if supplied. Summary detail, including automatic summaries over the agent result budget, retains complete Evidence for inspect_analysis_view kind esp-nvs (collections entries, pages, namespaces, anomalies) or evidence-json.",
    inputSchema: inspectEspNvsInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      espNvsReportSchema,
      espNvsSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Decode a standalone carved nvs.bin partition",
        input: { path: "/artifacts/nvs.bin" },
      },
      {
        title:
          "Decode the NVS partition at 0x9000 inside a full ESP32 flash dump",
        input: {
          path: "/artifacts/esp32_flash.bin",
          partition_offset: 36864,
          partition_bytes: 24576,
        },
      },
    ],
  },
  {
    name: "inspect_firmware_architecture_candidates",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata(
      "inspect_firmware_architecture_candidates",
      evidenceEffects,
    ),
    kind: "native-provider",
    description:
      "Propose ranked CPU family, word-size, byte-order, and Cortex-M load-base candidates for a local firmware blob or container without opening a disassembler session or changing open_binary's explicit-choice contract. Combines CRC-verified U-Boot uImage headers (keeping raw ih_arch beside its name and qualifying payload-relative load/entry addresses), validated embedded ELF e_machine censuses (reporting mixed when no strict majority exists), ARM M-profile vector tables with a load base checked against the program's own function pointers, instruction prologue/return signature censuses with alignment, hit counts, and runner-up margins, and ELF dynamic tables left in headerless images (such as objcopy -O binary output from a PIE link) with the load base, dynamic symbols, and relocations they imply. Reports explicit unknown with examined detector coverage when nothing qualifies, and states whether each candidate is admitted by open_binary format=raw-binary today.",
    inputSchema: inspectFirmwareArchitectureCandidatesInputSchema,
    outputSchema: evidenceResultOf(firmwareArchitectureCandidatesSchema),
    examples: [
      {
        title:
          "Inspect CPU and load-base candidates for a headerless firmware dump",
        input: { path: "/artifacts/firmware.bin" },
      },
    ],
  },
  {
    name: "inspect_firmware_vector_table",
    cli: true,
    ...toolContractMetadata("inspect_firmware_vector_table", evidenceEffects),
    kind: "native-provider",
    description: `${FIRMWARE_VECTOR_TABLE_DESCRIPTION} Supply base_address and optionally vector_table_offset. Supported profiles include armv6-m, armv7-m, armv7e-m, armv8-m.base, armv8-m.main, armv8.1-m.main, arm-a-r, riscv, avr and m68k. Reports InitialSP/InitialSSP, profile-specific architectural system exceptions, ARM A/R A32 B/LDR pc,[pc,#imm12]/MOV pc,#imm exception instructions (resolving in-slice literal pool handler pointers and Thumb bit-0 interworking), RISC-V JAL/C.J/AUIPC+JALR jump slots with trap_entry_address, AVR 2-byte RJMP and 4-byte JMP/RETI flash jump slots, M68000 big-endian exception/autovector/TRAP/user device vectors (flagging odd code/stack addresses), and shared default-handler stubs. Optional svd_xml binds external IRQ numbers to CMSIS-SVD peripheral interrupt names within max_svd_xml_nodes and max_svd_expanded_chars; unmapped IRQs keep name: null. Omitted detail returns complete Evidence inline when it fits the agent result budget. For larger results, CLI output includes delivery facts and the summary when it fits. Page a saved result using delivery.next, or use delivery.rerun.complete or delivery.rerun.retained if no copy was saved. MCP sessions that retain Evidence and offer inspect_analysis_view return a summary when it fits and can be retained. If it is withheld, follow details.reported_limits.agent_budget.next from the MCP resource_constraint error. Other MCP sessions return complete Evidence within the transport limit. Explicit detail complete returns all decoded slots inline. Explicit detail summary returns the summary with complete Evidence retained in the MCP session or saved in the CLI --evidence_output bundle. Page retained Evidence with inspect_analysis_view kind firmware-vector-table (collections arm_entries, arm_ar_slots, riscv_slots, avr_slots, m68k_entries, shared_handler_groups, anomalies) or evidence-json.`,
    inputSchema: inspectFirmwareVectorTableInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      firmwareVectorTableSchema,
      firmwareVectorTableSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Decode an STM32 Cortex-M4 vector table at 0x08000000",
        input: {
          path: "/artifacts/firmware.bin",
          architecture: "armv7-m",
          base_address: "0x08000000",
        },
      },
      {
        title: "Retain the decoded vector table and return its bounded summary",
        input: {
          path: "/artifacts/firmware.bin",
          architecture: "armv7-m",
          base_address: "0x08000000",
          detail: "summary",
        },
      },
    ],
  },
  {
    name: "inspect_firmware_mmio",
    cli: true,
    ...toolContractMetadata("inspect_firmware_mmio", evidenceEffects),
    kind: "native-provider",
    description:
      "Find the MMIO peripheral addresses a raw firmware image accesses, by linear disassembly at an explicit base_address without executing code. arm-thumb, arm-a32 and xtensa resolve PC-relative literal-pool loads (LDR, LDR.W, L32R) to in-image 32-bit pointers; riscv32/riscv64, mips32le/mips32be, ppc32be and arm64 pair high and low immediates (LUI/AUIPC, LIS, ADRP with ADDI/ORI/ADD or a load/store) into loads, stores and address materializations, with MIPS KSEG1 physical addresses. Addresses are classified by optional CMSIS-SVD svd_xml peripherals and registers, image bounds, and architectural maps (Cortex-M PPB/SCS blocks and peripheral bus, Espressif buses, RISC-V/PowerPC/ARM64 apertures) and grouped by peripheral. mmio_only (default true) drops RAM, flash and unclassified addresses. Omitted detail follows the agent result budget when the session retains Evidence and offers inspect_analysis_view. Oversized results return a retained summary when it fits and can be retained, or paging instructions. detail complete requests the full Evidence inline. detail summary retains complete Evidence for inspect_analysis_view kind firmware-mmio, collections accesses, peripheral_groups and anomalies.",
    inputSchema: inspectFirmwareMmioInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      firmwareMmioReportSchema,
      firmwareMmioSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Find MMIO pointers in a Cortex-M Thumb application image",
        input: {
          path: "/artifacts/stm32_app.bin",
          architecture: "arm-thumb",
          base_address: "0x08000000",
          detail: "summary",
        },
      },
      {
        title: "Find MIPS32 KSEG1 peripheral accesses in a router bootloader",
        input: {
          path: "/artifacts/router_bootloader.bin",
          architecture: "mips32be",
          base_address: "0xbfc00000",
          detail: "summary",
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
