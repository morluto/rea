import { STRUCTURED_RASTER_EXPORT_TOOL_CONTRACT } from "./structuredRasterExportToolContract.js";
import {
  inspectStructuredRasterCandidatesRequestSchema,
  structuredRasterCandidatesSchema,
} from "../../domain/native/structuredRasterCandidates.js";
import {
  inspectRawRasterCandidatesRequestSchema,
  rawRasterDiscoverySchema,
} from "../../domain/native/rawRasterCandidates.js";
import {
  cppClassesSchema,
  inspectCppClassesInputSchema,
} from "../../domain/native/cppClasses.js";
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
import { inspectByteEntropyInputSchema } from "../../domain/native/byteEntropy.js";
import { byteEntropyOutputSchema } from "./byteEntropyOutputSchema.js";
import { inspectFileStringsInputSchema } from "../../domain/native/fileStrings.js";
import { fileStringsOutputSchema } from "./fileStringsOutputSchema.js";
import {
  fileBytesSchema,
  inspectFileBytesInputSchema,
} from "../../domain/native/fileBytes.js";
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
  inspectPrivacyManifestsInputSchema,
  privacyManifestReportSchema,
} from "../../domain/apple/privacyManifestReport.js";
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
  STRUCTURED_RASTER_EXPORT_TOOL_CONTRACT,
  {
    name: "inspect_devicetree",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_devicetree", evidenceEffects),
    kind: "native-provider",
    description:
      "Read a local FDT offline (v16, v17 or compatible). Inspect the header, reservations, nodes, properties, bounded hex, strings, cells, parent-sized reg tuples, aliases and selected phandle references, including unresolved ones. Bindings, overlays and hardware state stay unknown. Malformed structure or exhausted budgets fail. Page inspect_analysis_view kind devicetree by offset/limit over nodes, properties (exact path required), reservations or references.",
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
      "Find PE32/PE32+ bytes after the larger of SizeOfHeaders and the last declared raw section end (PointerToRawData + SizeOfRawData). Ignore loader rounding, empty and uninitialized sections and section slack. If present, separate a bounded certificate_table from other ranges. Report offsets, sizes, SHA-256, 4096-byte entropy samples, first 16 bytes and recognized leading formats. No execution, packer detection or signature verification.",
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
      "Read local ELF32/ELF64 PT_NOTE and SHT_NOTE ranges, owners, types, descriptor SHA-256 and hex previews offline. Decodes GNU build-id, ABI-tag and gold versions, Linux CORE including auxv, Android .note.android.ident API-level and NDK and unverified FDO package and dlopen declarations. Absence applies only here. Bad ELF or table limits fail. Invalid or oversized FDO keeps raw Evidence with a decoding issue.",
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
      "Page DWARF 2–5 compile units in ELF (including compressed sections), Mach-O or PE by offset/limit. Uses .debug_info, .debug_abbrev, .debug_str, .debug_line_str and .debug_str_offsets. Read the unit header and root DIE for name, comp_dir, producer, language, dwo_name and file offsets. Unreadable units give partial coverage. Missing .debug_info says nothing about separate files. No child DIEs, types, lines or expressions. Pass the file inside a .dSYM and select architecture for universal Mach-O.",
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
      "Read UTF-8 RAD Studio MAP publics (default), lines, segments or segment_summary. Match an exact coordinate from the selected table or a case-sensitive public symbol. Preserves aliases, source tables and segment metadata. Malformed rows give partial coverage. Missing tables set page.table_present=false. Confirm the executable and address conversion separately.",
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
      "Check ELF, PE or Mach-O offline for Nim, Zig, Haskell (GHC), OCaml, D or Fortran (gfortran, Intel or LLVM Flang) markers, even when stripped. Returns matching symbols, messages, paths and producers with offsets, sections and explicit versions. Attribution needs one language and two distinct markers, one strong. Otherwise unknown. Scan data before code within max_scan_bytes and bound version text with max_version_bytes. Check examined_bytes and stopped_by for partial coverage. Universal Mach-O needs architecture. For Go, Rust or DWARF use inspect_go_binary, inspect_rust_binary or inspect_dwarf_units.",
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
    name: "inspect_elf_debug_link",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_elf_debug_link", evidenceEffects),
    kind: "native-provider",
    description:
      "Read local ELF32/ELF64 .gnu_debuglink, .gnu_debugaltlink, build IDs, lookup paths and .gnu_debugdata ranges offline. Verify only candidate_path by CRC32 and build ID (matches, does_not_match or cannot_verify). Never opens suggested paths or decodes MiniDebugInfo. Absence requires complete section names and applies only here. Bad headers or note limits fail.",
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
      "Inspect the x64 or ARM64 PE exception directory (.pdata entries): paged function begin/end/unwind RVAs, whether each entry starts a function or is a chained fragment of another, and each x64 chain's parent and primary entry. ARM64 entries add their packed or .xdata unwind fields and handler RVA in arm64. Counts cover every entry; malformed, unsorted, overlapping or unreadable entries are flagged. Leaf functions have no entry, so a missing entry does not prove no function starts there. No execution or disassembler; other machines report unsupported_machine.",
    inputSchema: inspectPeUnwindRangesInputSchema,
    outputSchema: evidenceResultOf(peUnwindRangesSchema),
    examples: [
      {
        title: "Count primary function entries and chained fragments",
        input: { path: "/artifacts/program.exe", limit: 0 },
      },
    ],
  },
  {
    name: "inspect_cpp_classes",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_cpp_classes", evidenceEffects),
    kind: "native-provider",
    description:
      "List the C++ classes in a PE image (MSVC RTTI) or an ELF program or library such as an Android .so (GCC or Clang RTTI): names, bases, and vftables with their virtual functions. For PE, kind mfc reads MFC CRuntimeClass records, which exist without RTTI: object size, schema number, CreateObject, base, vftables and Serialize. mfc-serializable finds the classes that define a saved-file format. No execution or disassembler.",
    inputSchema: inspectCppClassesInputSchema,
    outputSchema: evidenceResultOf(cppClassesSchema),
    examples: [
      {
        title: "Find the class that owns a virtual function",
        input: { path: "/artifacts/program.exe", function_address: "0x1c5a0" },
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
      "Page LC_FUNCTION_STARTS VM addresses and LC_DATA_IN_CODE entries in Mach-O offline. Select architecture for a universal file. Counts cover all entries. Reports missing or duplicate commands, bad __LINKEDIT ranges, truncated ULEB128 and malformed addresses. Tables over max_entries fail.",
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
      "Read process, exception, thread, image and register facts from Apple .ips crash reports (bug_type 309 only). join_path derives static addresses on a Mach-O UUID and architecture match. No symbolication or dSYM reads. Missing or truncated bodies fail.",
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
    name: "inspect_privacy_manifests",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_privacy_manifests", evidenceEffects),
    kind: "native-provider",
    description:
      "Find every PrivacyInfo.xcprivacy in an Apple app, check it against Apple's documented keys, values and rules, and compare each bundle's declared required-reason API categories with the C functions its executables import. Reads an .app directory, IPA or ZIP on any OS without running the app. missing means that the bundle's own manifest does not declare an imported API; applicability says whether Apple requires it on that platform. UserDefaults, active keyboards and other Objective-C or Swift API uses stay not_established.",
    inputSchema: inspectPrivacyManifestsInputSchema,
    outputSchema: evidenceResultOf(privacyManifestReportSchema),
    examples: [
      {
        title: "Check an app's privacy manifests",
        input: { path: "/artifacts/App.ipa" },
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
      "Read uncompressed ELF32/64 ET_REL Linux modules offline. Inspect ordered .modinfo, classic __versions and CONFIG_EXTENDED_MODVERSIONS CRCs (__version_ext_names, __version_ext_crcs), __ksymtab_strings, raw __kcrctab and __kcrctab_gpl ranges and hashes, lifecycle sections and signature ranges and hashes. No kernel_symbol structure decoding, PREL32 or pointer relocation resolution or certificate validation. Absence applies only here. Decompress gzip/xz/zstd externally first. Malformed headers or entry limits fail.",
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
      "Read ELF32/ELF64 ET_EXEC or ET_DYN dependencies without loading code. Inspect ordered DT_NEEDED (including duplicates), DT_SONAME, DT_RPATH, DT_RUNPATH with literal $ORIGIN, $LIB and $PLATFORM tokens, DT_FLAGS and DT_FLAGS_1, PT_INTERP, GNU versions, namespace maxima and .dynsym imports with known library@version. No PT_DYNAMIC means an empty inventory. Missing tables or unreadable strings give partial coverage. Cycles or exhausted budgets fail. Use inspect_kernel_module for relocatables and inspect_recorded_crash for cores. Page inspect_analysis_view kind elf-dependencies over needed, versions, definitions, maxima or imports by names, name_prefixes, indices or fields. coverage.total counts matches. issues supports only indices and paging.",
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
    name: "inspect_structured_raster_candidates",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata(
      "inspect_structured_raster_candidates",
      evidenceEffects,
    ),
    kind: "native-provider",
    description:
      "Find candidate raster descriptor tables under an explicit configurable grammar, not universal image detection. Choose flat bytes, caller logical/file segments, or the separately named fgs-records container grammar with footer size/CRC validation. No firmware ID or known resource address is used. Optional resource_family=record12-lut-registry locates a profile-declared pointer/count/LUT family, including palette slots and declared layouts, not arbitrary ABI inference. Its independent family_max_work budget is separate from generic scanning. Color previews require explicit theme/precision/alpha/sentinel/key policy; ambiguous registry identities require a selection. Reports inferred tables, format/bpp/offset-unit alternatives, coverage, logical offsets and bounded source mappings. Without an explicit family/color policy, palette/color/transparency/orientation remain unknown. Optional index-only thumbnails are artificial grayscale, not original colors. Numeric tables can pass. At most 128 MiB whole-file hashing, 16 MiB selected/materialized bytes, 4096 inferred resources; output defaults128 resources,4 thumbnails, shared256 mapping spans. Explicit truncation is not absence. Use raw heuristic discovery for unstructured smooth data; this operation requires compatible descriptor structure.",
    inputSchema: inspectStructuredRasterCandidatesRequestSchema,
    outputSchema: evidenceResultOf(structuredRasterCandidatesSchema),
    examples: [
      {
        title: "Inspect configured descriptor tables",
        input: { path: "/artifacts/firmware.bin", profile: "flat" },
      },
    ],
  },
  {
    name: "inspect_raw_raster_candidates",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_raw_raster_candidates", evidenceEffects),
    kind: "native-provider",
    description:
      "Rank unheadered raw raster hypotheses in a selected local byte range without signatures, extraction, target execution or external tools. Samples 2D continuity on an explicit offset/dimension/format grid. Returns inferred candidate layouts, scores (not probabilities), exact coverage and limitations. Structured non-image tables can pass; empty output is not absence. Width/height are sampled windows, not discovered image boundaries; channel order, orientation and alpha semantics remain unknown. Tight gray8/RGB888/RGBA8888 only, no indexed/padded/tiled/compressed formats. Whole file SHA-256 read capped at 128 MiB; selected range capped at 16 MiB. Use existing firmware region/entropy results to select a range, then review candidates with the raw raster preview workflow.",
    inputSchema: inspectRawRasterCandidatesRequestSchema,
    outputSchema: evidenceResultOf(rawRasterDiscoverySchema),
    examples: [
      {
        title: "Rank raw image candidates in a firmware range",
        input: { path: "/artifacts/firmware.bin", offset: 4096, length: 65536 },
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
      "Read printable strings and SHA-256 offline from any file. Even with an offset/length window the whole file is read. Returns byte offset, bytes, encoding, character count and up to 256 characters per match. Defaults to utf-8 (includes ASCII) and utf-16le. Also supports utf-16be. UTF-16 checks both alignments for printable Latin-1. Invalid sequences end a string. min_length counts characters (default 4). Above 32,768 matches the refusal suggests a smaller window. Summary gives encoding counts and first 64 matches. Page inspect_analysis_view kind file-strings by offset/limit. Use list_strings for cross-references.",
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
    name: "read_file_bytes",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("read_file_bytes", evidenceEffects),
    kind: "native-provider",
    description:
      "Read hex and ASCII at a raw file offset (default 0) offline. Each call hashes the whole file. Page with next_offset until null and pin expected_sha256 to reject changes.",
    inputSchema: inspectFileBytesInputSchema,
    outputSchema: evidenceResultOf(fileBytesSchema),
    examples: [
      {
        title: "Read the first bytes of an unrecognized file",
        input: { path: "/artifacts/unknown.dat", length: 256 },
      },
      {
        title: "Read the next window and pin the file digest",
        input: {
          path: "/artifacts/unknown.dat",
          offset: 256,
          length: 256,
          expected_sha256:
            "0000000000000000000000000000000000000000000000000000000000000000",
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
      "Read PE32/PE32+ standard and delay imports offline by DLL, name or ordinal, with ILT/IAT RVAs and descriptors. Only comparable complete standard tables get a pefile-compatible imphash. API use, loaded IAT, bound snapshots and forward resolution remain unknown. Missing tables or unreadable entries give partial coverage. Bad headers or exhausted budgets fail. Summary includes identity, hash, coverage and per-DLL counts and delay flags. Page inspect_analysis_view kind evidence-json.",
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
      "Read Rust UniFFI interfaces from PE or ELF exports without loading code. Lists objects, constructors, methods, functions and callbacks by namespace. Reads constant-return versions and checksums on x86, x86-64 and arm64. Decodes NAMESPACE and UDL_FILE, lists other metadata by kind. Argument and return types stay unknown. Ambiguous methods use the longer object name with a limitation. Unsupported formats or exhausted budgets fail. Summary counts each namespace. Page inspect_analysis_view kind evidence-json.",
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
      "Read one Windows minidump (MDMP) offline without attaching or downloading symbols. Inspect stream RVA ranges, SystemInfo, threads, AMD64 integer registers, exceptions, modules and recorded MemoryList and Memory64List ranges with SHA-256. IDs and paths describe the dump only. Unrecorded memory and uninterpreted streams stay unknown. Truncated, overlapping, duplicate or incomplete streams and exhausted budgets fail.",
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
      "Read PE exports (names, ordinals, forwarders, RVAs, addresses) or defined ELF dynamic symbols (binding, type, version) offline. Preserves aliases, hidden versions and raw-name qualifications. Without SHT_DYNSYM use PT_DYNAMIC and DT_HASH or DT_GNU_HASH. Unknown counts fail. Unresolved version names or unreadable entries give partial coverage. Page inspect_analysis_view kind native-exports over exports or issues by names, name_prefixes, indices and fields. source_index is parent-scoped. coverage.total counts matches. Use inspect_macho for Mach-O.",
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
      "Read ESP-IDF v1/v2 NVS partitions or 4096-byte aligned flash slices offline. Verify IEEE CRC32 (seed 0xFFFFFFFF) on headers and variable payloads. Read namespaces, integers (u8..u64, i8..i64), UTF-8 strings and single-page or chunked blobs (BLOB_IDX, BLOB_DATA). Skip damaged slots and flag corrupt or XTS-AES encrypted pages without decryption. max_entries limits inline rows only. Decoding still covers the partition. Use retained Evidence for all decoded entries. Page inspect_analysis_view kind esp-nvs over entries, pages, namespaces or anomalies, or use evidence-json.",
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
    description: `${FIRMWARE_VECTOR_TABLE_DESCRIPTION} Supply base_address and optional vector_table_offset. Reports initial stack pointers, exceptions, handler addresses, shared stubs and anomalies for the chosen profile, including ARM literal-pool targets and Thumb state, RISC-V trap_entry_address, AVR jump slots and odd M68000 addresses. Optional CMSIS-SVD svd_xml names external IRQs within max_svd_xml_nodes and max_svd_expanded_chars. Unmapped names are null. For large CLI results use delivery.next or delivery.rerun and save with --evidence_output. Page inspect_analysis_view kind firmware-vector-table over arm_entries, arm_ar_slots, riscv_slots, avr_slots, m68k_entries, shared_handler_groups or anomalies, or use evidence-json.`,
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
      "Report possible peripheral accesses from static firmware instructions at base_address. Uses literal pools or paired immediates for the selected architecture. Groups loads, stores and addresses by peripheral using image bounds, architecture maps (including MIPS KSEG1 physical addresses) and optional CMSIS-SVD svd_xml registers. mmio_only defaults to true and excludes RAM, flash and unclassified addresses. Page inspect_analysis_view kind firmware-mmio over accesses, peripheral_groups or anomalies.",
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
