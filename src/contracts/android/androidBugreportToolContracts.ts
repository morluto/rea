import {
  androidBugreportSchema,
  inspectAndroidBugreportInputSchema,
} from "../../domain/android/bugreport.js";
import { androidBugreportSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/androidBugreportSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

/** Static bugreport inspection is independent of ADB, a device, and active native providers. */
export const ANDROID_BUGREPORT_TOOL_CONTRACTS = [
  {
    name: "inspect_android_bugreport",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_android_bugreport", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Index a local Android bugreport ZIP (adb bugreport, or one collect_adb_bugreport saved) without a device, ADB, shell, or network. Returns version.txt; the main dumpstate report selected by main_entry.txt with its byte and line totals; header fields as printed (dumpstate time, build, fingerprint, bootloader, radio, SDK version, kernel, uptime, format version); every `------ TITLE (command) ------` section with its line and byte range and the duration dumpstate printed for it; every `DUMP OF SERVICE` heading with its priority, containing section, range and dumpsys duration; duration lines without a heading; and a ZIP contents inventory with path-derived roles (main-report, tombstone, anr-trace, filesystem-copy, proto, dumpstate-log). The report is scanned as a stream; section bodies and other members are not interpreted. To read a section's text, open_binary the ZIP, take the main report's occurrence_id from inspect_artifact (logical_path equals main_report.path), extract_artifact that ID, and read byte_length bytes at byte_offset; this tool does not change the active target. A missing or ambiguous main report succeeds with inventory, partial coverage and a limitation. Invalid ZIP input fails without partial success. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary of header, counts and slowest sections; inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectAndroidBugreportInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      androidBugreportSchema,
      androidBugreportSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Index a collected bugreport's sections and service dumps",
        input: { path: "/artifacts/bugreport-device-2026-01-01-00-00-00.zip" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
