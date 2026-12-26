import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  ARM_EXTERNAL_IRQ_BASE,
  armIrq0Address,
  armSlotMinimumBytes,
} from "../domain/firmware/armMProfileVectorWords.js";
import { declaredStartRole } from "../domain/firmware/intelHexProgram.js";
import {
  nativeIntelHexLoadImageSchema,
  type NativeLoadImage,
  type NativeLoadImageObservation,
} from "../domain/native/nativeLoadImage.js";
import { err, ok, type Result } from "../domain/result.js";
import { hexWord } from "../kernel/hexWord.js";
import { createLoadImageChecks } from "./GhidraLoadImageChecks.js";
import {
  GHIDRA_RAW_ENTRY_CONTEXT,
  ghidraRawBinaryLanguage,
} from "./GhidraRawBinaryLanguage.js";

type IntelHexTarget = Extract<BinaryTarget, { format: "intel-hex-program" }>;
type Mapping = NativeLoadImageObservation["mappings"][number];

const hex = (value: number): string => `0x${value.toString(16)}`;

export const withoutGhidraIntelHexFileOffsets = (
  observations: NativeLoadImageObservation,
) => ({
  ...observations,
  mappings: observations.mappings.map((mapping) => ({
    ...mapping,
    file_offset: null,
  })),
});

const mappingFacts = ({
  start,
  end,
  length,
  sha256,
  source_file_index,
  initialized,
  loaded,
  overlay,
  address_space,
  readable,
  writable,
  executable,
}: Omit<Mapping, "block" | "file_offset">) => ({
  start,
  end,
  length,
  sha256,
  source_file_index,
  initialized,
  loaded,
  overlay,
  address_space,
  readable,
  writable,
  executable,
});

export const unreadIntelHexContent = ({
  trailingLine,
}: Pick<IntelHexTarget["intelHex"], "trailingLine">): readonly string[] =>
  trailingLine === undefined
    ? []
    : [
        `The file holds more after its end record, from line ${String(trailingLine)} on. REA read only the program before it.`,
      ];

const irq0Guidance = ({
  selection,
  resetAddress,
  irq0,
}: IntelHexTarget["intelHex"]): string => {
  const slot = hex(armIrq0Address(selection.vectorAddress));
  const minimum = String(armSlotMinimumBytes(ARM_EXTERNAL_IRQ_BASE));
  if (irq0?.status === "reset-overlap")
    return `Reset at ${hex(resetAddress)} overlaps the ${minimum} bytes needed to include IRQ 0 at ${slot}. Confirm the table extent before interpreting that slot.`;
  if (irq0 === undefined)
    return `At the IRQ 0 offset (${slot}), a full four-byte word is unavailable in the selected program. Check whether the table spans at least ${minimum} bytes.`;
  const fact = `If the table spans at least ${minimum} bytes, IRQ 0 at ${slot} holds ${hexWord(irq0.word)}.`;
  switch (irq0.status) {
    case "null_entry":
      return `${fact} The entry is empty.`;
    case "erased_entry":
      return `${fact} The word looks erased.`;
    case "invalid_even_thumb_address":
      return `${fact} The Thumb bit is clear. Check the table selection.`;
    case "active": {
      const address = hex(irq0.address);
      if (irq0.coverage === "incomplete")
        return `${fact} The selected program lacks a complete first Thumb instruction at ${address}.`;
      if (irq0.coverage === "overlaps-table")
        return `${fact} The Thumb instruction at ${address} would overlap the table. Check its extent.`;
      return `${fact} To inspect the first bytes of the candidate Thumb handler, use read_bytes at ${address} with length ${String(irq0.instructionBytes)}.`;
    }
  }
};

const declaredStartGuidance = (
  program: IntelHexTarget["intelHex"],
): readonly string[] => {
  const { declaredStart, declaredStartSegment: segment } = program;
  return [
    ...(declaredStart === null
      ? []
      : [[hex(declaredStart), declaredStart] as const]),
    ...(segment === undefined
      ? []
      : [
          [
            `CS:IP ${segment.cs.toString(16).padStart(4, "0")}:${segment.ip.toString(16).padStart(4, "0")}`,
            segment.cs * 16 + segment.ip,
          ] as const,
        ]),
  ]
    .filter(
      ([, address]) => declaredStartRole(program, address) === "vector-table",
    )
    .map(
      ([label]) =>
        `The file declares its start as ${label}, the address of the selected vector table. REA uses the Reset address stored in that table, ${hex(program.resetAddress)}.`,
    );
};

export const decodedMapMismatch = (
  image: Result<NativeLoadImage, string>,
): Readonly<Record<string, string>> => {
  if (!image.ok) return { check: "unrepresentable", observed: image.error };
  const failed =
    "checks" in image.value
      ? image.value.checks.find(({ matched }) => !matched)
      : undefined;
  return failed === undefined
    ? { check: "observations" }
    : {
        check: failed.name,
        ...(failed.address === null ? {} : { address: failed.address }),
        expected: JSON.stringify(failed.expected),
        observed: JSON.stringify(failed.observed),
      };
};

export const attestGhidraIntelHexLoadImage = (
  target: IntelHexTarget,
  observations: NativeLoadImageObservation,
): Result<NativeLoadImage, string> => {
  const { intelHex: program, packedSha256 } = target;
  const language = ghidraRawBinaryLanguage("arm", program.selection.variant);
  const space = language.defaultAddressSpace;
  const entry = hex(program.resetAddress);
  const { checks, check, checkSource } = createLoadImageChecks();

  check("executable_format", "Raw Binary", observations.executable_format);
  check("language_id", language.languageId, observations.language_id);
  check(
    "compiler_spec_id",
    language.compilerSpecId,
    observations.compiler_spec_id,
  );
  check("image_base", "0x0", observations.image_base);
  check("default_address_space", space, observations.default_address_space);
  checkSource(observations.source_files, program.decodedBytes, packedSha256);

  const pending = new Map(
    program.regions.map((region) => {
      const expected = mappingFacts({
        start: hex(region.start),
        end: hex(region.start + region.length - 1),
        length: region.length,
        sha256: region.sha256,
        source_file_index: 0,
        initialized: true,
        loaded: true,
        overlay: false,
        address_space: space,
        readable: true,
        writable: true,
        executable: true,
      });
      return [expected.start, expected] as const;
    }),
  );
  for (const mapping of observations.mappings) {
    if (mapping.file_offset !== null)
      check("mapping_file_offset_absent", true, false, null, mapping.start);
    const expected = pending.get(mapping.start);
    check(
      "decoded_region_mapping",
      expected ?? null,
      mappingFacts(mapping),
      null,
      mapping.start,
    );
    pending.delete(mapping.start);
  }
  for (const [start, expected] of pending)
    check("decoded_region_mapping", expected, null, null, start);

  check("entry_points", [entry], observations.entry_points);
  const thumb = GHIDRA_RAW_ENTRY_CONTEXT.thumb;
  check(
    "entry_context_addresses",
    [entry],
    observations.entry_context.map(({ address }) => address),
  );
  check(
    `entry_context.${thumb.register}`,
    [thumb.value],
    observations.entry_context
      .filter(({ address }) => address === entry)
      .flatMap(({ registers }) =>
        registers
          .filter(({ name }) => name === thumb.register)
          .map(({ value_hex }) => value_hex),
      ),
    null,
    entry,
  );
  check("relocation_records", [], observations.relocations);

  const verified = checks.every(({ matched }) => matched);
  const resetVector = hexWord(program.resetWord);
  const represented = nativeIntelHexLoadImageSchema.safeParse({
    status: verified ? "verified" : "mismatch",
    format: "intel-hex-program",
    target_sha256: target.sha256,
    packed_sha256: packedSha256,
    architecture: target.architecture,
    architecture_variant: program.selection.variant,
    language_id: language.languageId,
    compiler_spec_id: language.compilerSpecId,
    decoded_bytes: program.decodedBytes,
    regions: program.regions.map((region) => ({
      address: hex(region.start),
      size: region.length,
      sha256: region.sha256,
      backing: {
        kind: "decoded-region",
        ordinal: region.ordinal,
        first_line: region.firstLine,
        last_line: region.lastLine,
        record_count: region.recordCount,
      },
    })),
    entry: {
      address: entry,
      isa_mode: "thumb",
      role: "reset",
      basis: "vector-table",
    },
    vector_table: {
      address: hex(program.selection.vectorAddress),
      initial_stack_pointer: hexWord(program.initialStackPointer),
      reset_vector: resetVector,
    },
    observations: withoutGhidraIntelHexFileOffsets(observations),
    checks,
    limitations: [
      ...unreadIntelHexContent(program),
      ...declaredStartGuidance(program),
      verified
        ? `The selected table stores Reset as ${resetVector}. The low bit indicates Thumb mode. To inspect startup code, use analyze_function with procedure ${entry} (entry.address).`
        : "The imported image disagrees with the selected HEX program. Review the failed checks before following Reset.",
      ...(verified ? [irq0Guidance(program)] : []),
      "The packed file is derived from decoded Intel HEX records. Mapping ends are inclusive. Line bounds trace contributing records and may span other records or gaps.",
      "Verification covers decoded regions and the selected Thumb Reset entry. Exact read, write and execute permissions are import settings. Any other mapping fails verification.",
      "The initial stack pointer is reported as stored. Table length, boot behavior, hardware state and runtime permissions are unverified.",
    ],
  });
  return represented.success
    ? ok(represented.data)
    : err("Intel HEX load-image comparison could not be represented.");
};
