import type { AppConfig } from "../config/types.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { EspAppProgram } from "../domain/firmware/espAppProgram.js";
import { espFlashProgramRecovery } from "../domain/providerAlternativeRecovery.js";
import { binaryTargetSelection } from "../domain/targetIdentity.js";

export type EspAppTarget = Extract<BinaryTarget, { format: "esp-app-program" }>;

export const isEspAppTarget = (target: BinaryTarget): target is EspAppTarget =>
  target.format === "esp-app-program";

export const GHIDRA_ESP_APP_LANGUAGE = {
  languageId: "RISCV:LE:32:default",
  compilerSpecId: "gcc",
  defaultAddressSpace: "ram",
} as const;

export const GHIDRA_ESP_APP_PERMISSIONS = {
  loaded: "rwx",
  mapped: "rx",
} as const;

export const ghidraEspAppImport = ({ entry, ranges }: EspAppProgram) => ({
  languageId: GHIDRA_ESP_APP_LANGUAGE.languageId,
  compilerSpecId: GHIDRA_ESP_APP_LANGUAGE.compilerSpecId,
  plan: [
    entry,
    ...ranges.map(
      ({ load_addr, data_len, dump_offset, classification }) =>
        `${load_addr},${data_len},${dump_offset},${GHIDRA_ESP_APP_PERMISSIONS[classification]}`,
    ),
    "",
  ].join("\n"),
});

export const ghidraEspAppLimitations = ({
  chip,
  image_end,
  image_limitations,
  layout_limitations,
  partition_size,
  slot_length,
}: EspAppProgram): string[] => [
  "Ghidra maps only the selected app's file-backed segments. Mapping ends are inclusive. Dump offsets identify bytes in the original input file. Flash and load addresses use separate coordinate systems.",
  `Ghidra treats loaded segments as writable, flash mappings as read-only and both as executable for analysis. Stored initializers may change at runtime. Actual permissions, zero-initialized memory and registers are unknown. The generic RISC-V processor specification supplies no ESP32-${chip.target.slice(5).toUpperCase()} peripheral or ROM model.`,
  "The app header's entry address identifies a starting point for static analysis. Boot selection and reachability are unverified.",
  ...(slot_length === partition_size
    ? []
    : [
        `The dump captures ${slot_length} of ${partition_size} partition bytes. Verification covers the image through app offset ${image_end}.`,
      ]),
  ...layout_limitations,
  ...image_limitations,
];

export const ghidraEspAppUnsupportedReason = (
  target: BinaryTarget,
  platform: NodeJS.Platform,
): string | null =>
  isEspAppTarget(target) && platform === "win32"
    ? "Ghidra opens selected ESP RISC-V app partitions on Linux and macOS. To inspect the dump on this host, open it as esp-flash-image with the same flash and partition table offsets."
    : null;

export const ghidraContainerRecovery = (
  target: BinaryTarget,
  platform: NodeJS.Platform,
): string | undefined =>
  target.format === "esp-flash-image" && platform !== "win32"
    ? espFlashProgramRecovery()
    : undefined;

export const ghidraEspAppTargetDiagnostics = (target: EspAppTarget) => ({
  target_sha256: target.sha256,
  target_selection: binaryTargetSelection(target) ?? null,
});

type EspAppImportOverrides = Pick<
  AppConfig,
  | "ghidraExistingProject"
  | "ghidraCheckpointDirectory"
  | "ghidraLanguageOverride"
  | "ghidraDisabledAnalyzers"
  | "ghidraAnalyzerOptions"
  | "ghidraSeedFile"
  | "ghidraNativeAotJar"
>;

const ESP_APP_IMPORT_CONSTRAINT =
  "ESP RISC-V app analysis requires a fresh Ghidra import with the pinned processor and default analysis settings.";

export const ghidraEspAppConfigurationError = (
  target: BinaryTarget,
  overrides: EspAppImportOverrides,
): ConfigurationError | undefined => {
  if (!isEspAppTarget(target)) return undefined;
  const settings = (
    [
      [
        "REA_GHIDRA_PROJECT_PATH",
        overrides.ghidraExistingProject !== undefined,
      ],
      [
        "REA_GHIDRA_CHECKPOINT_DIR",
        overrides.ghidraCheckpointDirectory !== undefined,
      ],
      [
        "REA_GHIDRA_LANGUAGE_ID",
        overrides.ghidraLanguageOverride !== undefined,
      ],
      [
        "REA_GHIDRA_COMPILER_SPEC_ID",
        overrides.ghidraLanguageOverride?.compilerSpecId !== undefined,
      ],
      [
        "REA_GHIDRA_DISABLED_ANALYZERS",
        (overrides.ghidraDisabledAnalyzers?.length ?? 0) > 0,
      ],
      [
        "REA_GHIDRA_ANALYZER_OPTIONS",
        (overrides.ghidraAnalyzerOptions?.length ?? 0) > 0,
      ],
      ["REA_GHIDRA_SEED_FILE", overrides.ghidraSeedFile !== undefined],
      ["REA_GHIDRA_NATIVEAOT_JAR", overrides.ghidraNativeAotJar !== undefined],
    ] as const
  )
    .filter(([, active]) => active)
    .map(([setting]) => setting);
  if (settings.length === 0) return undefined;
  return new ConfigurationError(ESP_APP_IMPORT_CONSTRAINT, {
    settings: settings.map((setting) => ({
      setting,
      constraint: ESP_APP_IMPORT_CONSTRAINT,
    })),
    remediationAction: `Unset ${settings.join(", ")} in the environment that starts REA, restart REA, and reopen the same app occurrence.`,
    diagnostics: ghidraEspAppTargetDiagnostics(target),
  });
};
