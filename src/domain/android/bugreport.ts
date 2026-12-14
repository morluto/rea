import { z } from "zod";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { coverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";

/** Format identity for typed Android bugreport parse failures. */
export const ANDROID_BUGREPORT_FORMAT = "android-bugreport";

const uint = z.number().int().min(0).max(0xffffffff);
const count = z.number().int().nonnegative();

/** Hard ceiling on the caller-selected input read budget. */
export const MAX_INSPECT_ANDROID_BUGREPORT_FILE_BYTES = 536870912;
/** Hard ceiling on ZIP members inventoried in one bugreport. */
export const MAX_INSPECT_ANDROID_BUGREPORT_ENTRIES = 65536;
/** Hard ceiling on expanded main-report bytes scanned in one call. */
export const MAX_INSPECT_ANDROID_BUGREPORT_REPORT_BYTES = 0xffffffff;
/** Hard ceiling on the bytes of one report line kept for marker recognition. */
export const MAX_INSPECT_ANDROID_BUGREPORT_LINE_BYTES = 1024 * 1024;
/** Hard ceiling on indexed sections and service dumps together. */
export const MAX_INSPECT_ANDROID_BUGREPORT_RECORDS = 262144;

/** Each per-call budget's schema bounds and omitted value. */
export const ANDROID_BUGREPORT_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: MAX_INSPECT_ANDROID_BUGREPORT_FILE_BYTES,
    // The ZIP is read by range and hashed in one streaming pass; only the
    // directory and two one-line members are retained.
    default_value: 256 * 1024 * 1024,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: MAX_INSPECT_ANDROID_BUGREPORT_ENTRIES,
    default_value: 4096,
  },
  max_report_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_INSPECT_ANDROID_BUGREPORT_REPORT_BYTES,
    // The report is scanned as a stream, so this bounds time, not memory.
    default_value: 1024 * 1024 * 1024,
  },
  max_line_bytes: {
    unit: "bytes",
    minimum: 256,
    maximum: MAX_INSPECT_ANDROID_BUGREPORT_LINE_BYTES,
    // Markers and header fields are short; log lines can be arbitrarily long.
    default_value: 4096,
  },
  max_records: {
    unit: "count",
    minimum: 1,
    maximum: MAX_INSPECT_ANDROID_BUGREPORT_RECORDS,
    default_value: 16384,
  },
} as const;
export type AndroidBugreportBudget = keyof typeof ANDROID_BUGREPORT_BUDGETS;

/** The per-call control that stopped a bugreport read, from the schema's bounds. */
export const androidBugreportBudgetLimit =
  parameterBudgetLimitFor<AndroidBugreportBudget>(ANDROID_BUGREPORT_BUDGETS);

/** Path-derived member roles; member contents other than the main report are not read. */
export const ANDROID_BUGREPORT_ENTRY_ROLES = [
  "main-report",
  "main-entry",
  "version",
  "dumpstate-log",
  "tombstone",
  "anr-trace",
  "filesystem-copy",
  "proto",
  "other",
] as const;
export type AndroidBugreportEntryRole =
  (typeof ANDROID_BUGREPORT_ENTRY_ROLES)[number];

/**
 * Naming convention for one logical member path. `mainReport` is the path the
 * archive's own `main_entry.txt` (or a single candidate) selected, if any.
 */
export const androidBugreportEntryRole = (
  path: string,
  mainReport: string | null,
): AndroidBugreportEntryRole => {
  if (path === mainReport) return "main-report";
  if (path === "main_entry.txt") return "main-entry";
  if (path === "version.txt") return "version";
  if (path === "dumpstate_log.txt") return "dumpstate-log";
  if (path.startsWith("FS/data/tombstones/")) return "tombstone";
  if (path.startsWith("FS/data/anr/")) return "anr-trace";
  if (path.startsWith("FS/")) return "filesystem-copy";
  if (path.startsWith("proto/")) return "proto";
  return "other";
};

/** A root member named like dumpstate's main text report. */
export const isAndroidBugreportReportName = (path: string): boolean =>
  /^bugreport-[^/]*\.txt$/u.test(path);

/** Header fields dumpstate prints once before the first section, by output key. */
export const ANDROID_BUGREPORT_HEADER_FIELDS = {
  Build: "build",
  "Build fingerprint": "build_fingerprint",
  Bootloader: "bootloader",
  Radio: "radio",
  Network: "network",
  "Android SDK version": "sdk_version",
  Kernel: "kernel",
  Uptime: "uptime",
  "Bugreport format version": "format_version",
  "Dumpstate info": "dumpstate_info",
} as const;
export type AndroidBugreportHeaderField =
  (typeof ANDROID_BUGREPORT_HEADER_FIELDS)[keyof typeof ANDROID_BUGREPORT_HEADER_FIELDS];

/** One marker line of a dumpstate text report. */
export type AndroidBugreportMarker =
  | {
      readonly kind: "section";
      readonly title: string;
      readonly command: string | null;
    }
  | {
      readonly kind: "section-duration";
      readonly title: string;
      readonly seconds: number;
    }
  | {
      readonly kind: "service";
      readonly name: string;
      readonly priority: string | null;
    }
  | {
      readonly kind: "service-duration";
      readonly name: string;
      readonly seconds: number;
    };

const SECTION_OPEN = "------ ";
const SECTION_CLOSE = " ------";
const DURATION_OF = "s was the duration of ";
const SERVICE_OPEN = "DUMP OF SERVICE ";
const SERVICE_DURATION_OPEN = "--------- ";
const SERVICE_DURATION_OF = "s was the duration of dumpsys ";
const SERVICE_DURATION_END = ", ending at: ";

/** A printed duration such as `2.434` or `0`; undefined for anything else. */
const printedSeconds = (text: string): number | undefined =>
  /^\d{1,15}(?:\.\d{1,15})?$/u.test(text) ? Number(text) : undefined;

const isUpperWord = (text: string): boolean => /^[A-Z]+$/u.test(text);

/**
 * Recognize the lines dumpstate and dumpsys print around their output:
 * `------ TITLE (command) ------`, the matching duration footer, and each
 * `DUMP OF SERVICE` heading with its duration line. Any other line is body
 * text and returns undefined.
 *
 * Each form is split at fixed delimiters found with one search, so the time
 * to read a line grows with its length and no crafted line is rescanned.
 */
export const androidBugreportMarker = (
  line: string,
): AndroidBugreportMarker | undefined => {
  if (line.startsWith(SECTION_OPEN)) {
    if (
      !line.endsWith(SECTION_CLOSE) ||
      line.length < SECTION_OPEN.length + SECTION_CLOSE.length + 1
    )
      return undefined;
    const inner = line.slice(SECTION_OPEN.length, -SECTION_CLOSE.length);
    // `N.NNNs was the duration of 'TITLE'`
    const of = inner.indexOf(DURATION_OF);
    if (
      of > 0 &&
      inner.endsWith("'") &&
      inner[of + DURATION_OF.length] === "'"
    ) {
      const seconds = printedSeconds(inner.slice(0, of));
      const title = inner.slice(of + DURATION_OF.length + 1, -1);
      if (seconds !== undefined && title !== "")
        return { kind: "section-duration", title, seconds };
    }
    // `TITLE (command)`: the command starts at the first ` (`.
    const open = inner.endsWith(")") ? inner.indexOf(" (", 1) : -1;
    if (open > 0)
      return {
        kind: "section",
        title: inner.slice(0, open),
        command: inner.slice(open + 2, -1),
      };
    return inner.trim() === ""
      ? undefined
      : { kind: "section", title: inner, command: null };
  }
  if (line.startsWith(SERVICE_OPEN)) {
    if (!line.endsWith(":")) return undefined;
    const rest = line.slice(SERVICE_OPEN.length, -1);
    const space = rest.indexOf(" ");
    // `PRIORITY name`: a leading upper-case word before the service name.
    if (
      space > 0 &&
      space + 1 < rest.length &&
      rest[space + 1] !== " " &&
      isUpperWord(rest.slice(0, space))
    )
      return {
        kind: "service",
        name: rest.slice(space + 1),
        priority: rest.slice(0, space),
      };
    return rest === "" || rest.startsWith(" ")
      ? undefined
      : { kind: "service", name: rest, priority: null };
  }
  if (line.startsWith(SERVICE_DURATION_OPEN)) {
    const of = line.indexOf(SERVICE_DURATION_OF);
    const end = line.lastIndexOf(SERVICE_DURATION_END);
    const nameAt = of + SERVICE_DURATION_OF.length;
    if (of < 0 || end <= nameAt) return undefined;
    const seconds = printedSeconds(
      line.slice(SERVICE_DURATION_OPEN.length, of),
    );
    return seconds === undefined
      ? undefined
      : { kind: "service-duration", name: line.slice(nameAt, end), seconds };
  }
  return undefined;
};

/** Complete bounded inspection of one Android bugreport ZIP. */
export const inspectAndroidBugreportInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an Android bugreport ZIP (adb bugreport)",
  ),
  max_file_bytes: parameterBudgetSchema(
    ANDROID_BUGREPORT_BUDGETS.max_file_bytes,
  ).describe(
    `Maximum stable artifact bytes to read (default ${String(ANDROID_BUGREPORT_BUDGETS.max_file_bytes.default_value)})`,
  ),
  max_entries: parameterBudgetSchema(
    ANDROID_BUGREPORT_BUDGETS.max_entries,
  ).describe(
    "Maximum ZIP entries to inventory; exceeding the budget fails without partial success",
  ),
  max_report_bytes: parameterBudgetSchema(
    ANDROID_BUGREPORT_BUDGETS.max_report_bytes,
  ).describe(
    "Maximum expanded bytes of the main dumpstate report to scan; a larger report fails without partial success",
  ),
  max_line_bytes: parameterBudgetSchema(
    ANDROID_BUGREPORT_BUDGETS.max_line_bytes,
  ).describe(
    "Maximum bytes of one report line kept to recognize markers and header fields; the rest of a longer line is scanned past and reported in a limitation if it began like a marker",
  ),
  max_records: parameterBudgetSchema(
    ANDROID_BUGREPORT_BUDGETS.max_records,
  ).describe(
    "Maximum indexed sections plus service dumps; exceeding the budget fails without partial success",
  ),
});

const text = z.string().min(1);
const nullableText = text.nullable();
const seconds = z.number().nonnegative();

const extent = {
  /** 1-based line of the marker that starts the record. */
  line: z.number().int().positive(),
  /** Byte offset of that line in the expanded main report. */
  byte_offset: count,
  /**
   * Lines from the marker to the next section heading or the end; a service
   * dump also ends at the next service dump.
   */
  line_count: z.number().int().positive(),
  byte_length: count,
};

const contentSchema = z.strictObject({
  /** ZIP member name as stored in the archive. */
  name: text,
  /**
   * The member's logical path under the artifact inventory's rules (leading
   * `./` removed, NFC, backslashes literal), so it equals inspect_artifact's
   * logical_path for the same member. Drives role and lookup.
   */
  path: text,
  uncompressed_size: count.nullable(),
  compressed_size: count.nullable(),
  role: z.enum(ANDROID_BUGREPORT_ENTRY_ROLES),
  encrypted: z.boolean(),
});

/** Observed bugreport inventory and main-report index; unknowns stay null. */
export const androidBugreportSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format_version: nullableText.describe(
    "version.txt as written; null when absent or unreadable",
  ),
  main_report: z
    .strictObject({
      /** ZIP member name as stored in the archive. */
      name: text,
      /** The member's logical path; equals inspect_artifact's logical_path. */
      path: text,
      bytes: count,
      lines: count,
      selected_by: z.enum(["main-entry", "single-candidate"]),
    })
    .nullable()
    .describe(
      "The dumpstate text report that was scanned; null when none was selected",
    ),
  header: z
    .strictObject({
      dumpstate_time: nullableText,
      build: nullableText,
      build_fingerprint: nullableText,
      bootloader: nullableText,
      radio: nullableText,
      network: nullableText,
      sdk_version: nullableText,
      kernel: nullableText,
      uptime: nullableText,
      format_version: nullableText,
      dumpstate_info: nullableText,
    })
    .nullable()
    .describe("Fields dumpstate printed before the first section, as printed"),
  sections: z.array(
    z.strictObject({
      title: text,
      command: nullableText,
      ...extent,
      duration_seconds: seconds
        .nullable()
        .describe("From dumpstate's own duration line for this title"),
    }),
  ),
  services: z.array(
    z.strictObject({
      name: text,
      priority: nullableText,
      /** Index into sections of the section that contains the dump; null before any. */
      section: count.nullable(),
      ...extent,
      duration_seconds: seconds.nullable(),
    }),
  ),
  unmatched_durations: z
    .array(
      z.strictObject({
        title: text,
        seconds,
        line: z.number().int().positive(),
      }),
    )
    .describe(
      "Section duration lines whose title has no earlier section heading still awaiting one",
    ),
  contents: z.array(contentSchema),
  coverage: z.strictObject({
    // Unknown when the central directory leaves member-region bytes
    // unaccounted for; partial when no main report was scanned.
    status: coverageStatusSchema,
    entries: uint,
    examined_report_bytes: count,
  }),
  limitations: z.array(text).min(1),
});

export type AndroidBugreport = z.infer<typeof androidBugreportSchema>;
export type InspectAndroidBugreportInput = z.infer<
  typeof inspectAndroidBugreportInputSchema
>;
