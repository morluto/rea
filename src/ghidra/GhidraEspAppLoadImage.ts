import { hexLiteral } from "../domain/hexLiteral.js";
import {
  nativeEspAppLoadImageSchema,
  type NativeLoadImage,
  type NativeLoadImageObservation,
} from "../domain/native/nativeLoadImage.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  GHIDRA_ESP_APP_LANGUAGE,
  ghidraEspAppLimitations,
  GHIDRA_ESP_APP_PERMISSIONS,
  type EspAppTarget,
} from "./GhidraEspAppProfile.js";
import { createLoadImageChecks } from "./GhidraLoadImageChecks.js";

type Mapping = NativeLoadImageObservation["mappings"][number];
type MappingFacts = Omit<Mapping, "block">;

const mappingFacts = ({
  start,
  end,
  address_space,
  initialized,
  loaded,
  overlay,
  readable,
  writable,
  executable,
  length,
  source_file_index,
  file_offset,
  sha256,
}: MappingFacts) => ({
  start,
  end,
  address_space,
  initialized,
  loaded,
  overlay,
  readable,
  writable,
  executable,
  length,
  source_file_index,
  file_offset,
  sha256,
});

export const attestGhidraEspAppLoadImage = (
  target: EspAppTarget,
  observations: NativeLoadImageObservation,
): Result<NativeLoadImage, string> => {
  const { entry, ranges, ...app } = target.espApp;
  const entryAddress = hexLiteral(entry);
  const entryRange = ranges.find(
    (range) =>
      range.load_addr <= entry && entry + 2 <= range.load_addr + range.data_len,
  );
  if (entryRange === undefined || entry % 2 !== 0)
    return err(
      "The selected ESP app entry lacks a file-backed halfword. Reinspect the original dump and reopen the selected app occurrence.",
    );
  const entryFileOffset = entryRange.dump_offset + entry - entryRange.load_addr;
  const { languageId, compilerSpecId, defaultAddressSpace } =
    GHIDRA_ESP_APP_LANGUAGE;
  const { checks, check, checkSource } = createLoadImageChecks();

  check("selected_root_sha256", target.sha256, app.root_sha256);
  check("executable_format", "Raw Binary", observations.executable_format);
  check("language_id", languageId, observations.language_id);
  check("compiler_spec_id", compilerSpecId, observations.compiler_spec_id);
  check("image_base", "0x0", observations.image_base);
  check(
    "default_address_space",
    defaultAddressSpace,
    observations.default_address_space,
  );
  checkSource(observations.source_files, undefined, target.sha256);
  const slotEnd = app.slot_offset + app.slot_length;
  const sourceSize = observations.source_files[0]?.size ?? null;
  check(
    "source_file_covers_selected_slot",
    true,
    sourceSize !== null && sourceSize >= slotEnd,
    app.slot_offset,
  );

  const pending = new Map(
    ranges.map((range) => {
      const expected = mappingFacts({
        start: hexLiteral(range.load_addr),
        end: hexLiteral(range.load_addr + range.data_len - 1),
        address_space: defaultAddressSpace,
        initialized: true,
        loaded: true,
        overlay: false,
        readable: true,
        writable: GHIDRA_ESP_APP_PERMISSIONS[range.classification] === "rwx",
        executable: true,
        length: range.data_len,
        source_file_index: 0,
        file_offset: range.dump_offset,
        sha256: range.sha256,
      });
      return [expected.start, expected] as const;
    }),
  );
  for (const mapping of observations.mappings) {
    if (
      mapping.address_space !== defaultAddressSpace &&
      !mapping.initialized &&
      !mapping.overlay &&
      !mapping.executable &&
      mapping.source_file_index === null &&
      mapping.file_offset === null &&
      mapping.sha256 === null
    )
      continue;
    const expected = pending.get(mapping.start);
    check(
      "esp_app_segment_mapping",
      expected ?? null,
      mappingFacts(mapping),
      expected?.file_offset ?? mapping.file_offset,
      mapping.start,
    );
    pending.delete(mapping.start);
  }
  for (const [start, expected] of pending)
    check(
      "esp_app_segment_mapping",
      expected,
      null,
      expected.file_offset,
      start,
    );

  check(
    "entry_points",
    [entryAddress],
    observations.entry_points,
    entryFileOffset,
    entryAddress,
  );
  check("relocation_records", [], observations.relocations);

  const result = nativeEspAppLoadImageSchema.safeParse({
    status: checks.every(({ matched }) => matched) ? "verified" : "mismatch",
    format: "esp-app-program",
    target_sha256: target.sha256,
    architecture: target.architecture,
    language_id: languageId,
    compiler_spec_id: compilerSpecId,
    app,
    regions: ranges.map((range) => ({
      address: hexLiteral(range.load_addr),
      size: range.data_len,
      sha256: range.sha256,
      backing: {
        kind: "esp-app-segment",
        index: range.index,
        classification: range.classification,
        app_offset: range.app_offset,
        dump_offset: range.dump_offset,
        flash_address: range.flash_address,
      },
    })),
    entry: { address: entryAddress, file_offset: entryFileOffset },
    observations,
    checks,
    limitations: ghidraEspAppLimitations(target.espApp),
  });
  return result.success
    ? ok(result.data)
    : err("ESP app load-image comparison could not be represented.");
};
