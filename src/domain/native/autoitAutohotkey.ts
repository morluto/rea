import { z } from "zod";
import {
  MAX_INSPECT_PE_FILE_BYTES,
  PE_RESOURCE_ENTRY_BUDGET,
} from "./peResources.js";
import { parameterBudgetSchema } from "../parameterBudget.js";
import { BINARY_ARCHITECTURES } from "../binaryTargetTypes.js";
import { digestSchema } from "../digests.js";
import { NODE_MAX_STRING_LENGTH } from "../analysisResourceLimits.js";
import { jsonStringCodeUnits } from "../jsonSerialization.js";
import { decodeStrictUtf8, isStrictUtf8 } from "../strictUtf8.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";

/** RT_RCDATA, the resource type both compilers store their payload under. */
export const RT_RCDATA = 10;
/** Ahk2Exe's resource name when it compiles from a `.bin` base. */
export const AUTOHOTKEY_SCRIPT_RESOURCE_NAME = ">AUTOHOTKEY SCRIPT<";
/** Ahk2Exe's resource ID when it compiles from an `.exe` base. */
export const AUTOHOTKEY_SCRIPT_RESOURCE_ID = 1;
/** Aut2Exe's resource name for the AU3 container (EA06 compilers). */
export const AUTOIT_SCRIPT_RESOURCE_NAME = "SCRIPT";
/** The first line Ahk2Exe writes before the compiled script. */
export const AUTOHOTKEY_COMPILER_LINE =
  /^; <COMPILER: v([0-9][0-9A-Za-z.+-]{0,31})>(?:\r\n|\r|\n|$)/;
/** Bytes that hold a UTF-8 signature and the longest compiler line. */
export const AUTOHOTKEY_COMPILER_PROBE_BYTES = 64;
/**
 * JSON code units of all script text one report keeps. Evidence hashing
 * serializes each text as one JSON string, where a control character takes six
 * code units, so the text must fit Node's single-string ceiling after
 * escaping. One mebibyte is reserved for the rest of the Evidence document.
 */
export const AUTOHOTKEY_TEXT_JSON_CODE_UNITS =
  NODE_MAX_STRING_LENGTH - 1024 * 1024;
/** AU3 container magic: 16 fixed bytes then `AU3!`; a 4-byte subtype follows. */
export const AU3_CONTAINER_MAGIC = Buffer.concat([
  Buffer.from("a3484bbe986c4aa9994c530a86d6487d", "hex"),
  Buffer.from("AU3!", "latin1"),
]);
/** Magic plus the 4-byte subtype. */
export const AU3_CONTAINER_HEADER_BYTES = AU3_CONTAINER_MAGIC.length + 4;
/** Section names the UPX and MPRESS packers leave in a packed image. */
export const PACKER_SECTION_NAMES = [
  "UPX0",
  "UPX1",
  "UPX2",
  ".MPRESS1",
  ".MPRESS2",
] as const;

export const inspectAutoitAutohotkeyInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE executable or an AutoIt .a3x file",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PE_FILE_BYTES)
    .default(67_108_864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, the resource directory, the overlay start and the script resources (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_entries: parameterBudgetSchema(PE_RESOURCE_ENTRY_BUDGET).describe(
    "Maximum resource directory entries to examine; exceeding the budget fails without partial success",
  ),
});
export type InspectAutoitAutohotkeyInput = z.infer<
  typeof inspectAutoitAutohotkeyInputSchema
>;

const uint = z.number().int().min(0).max(0xffffffff);

const resourceKeySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("name"), name: z.string().min(1) }),
  z.strictObject({ kind: z.literal("id"), id: uint }),
]);

const autohotkeyScriptSchema = z.strictObject({
  /** The RT_RCDATA entry that holds the script. */
  resource: resourceKeySchema,
  /** Artifact file offset of the resource data. */
  offset: uint,
  bytes: uint,
  sha256: digestSchema,
  /** Version from Ahk2Exe's `; <COMPILER: vX>` first line; null without it. */
  compiler_version: z.string().min(1).nullable(),
  /** The data starts with a UTF-8 byte order mark. */
  utf8_bom: z.boolean(),
  /** `utf-8` when the data decodes as UTF-8; `not-utf-8` otherwise. */
  encoding: z.enum(["utf-8", "not-utf-8"]),
  /**
   * The complete script text, without a byte order mark; null when not UTF-8
   * or when `text_omitted` says why it was left out.
   */
  text: z.string().nullable(),
  /**
   * `exceeds-evidence-size` when UTF-8 text is left out because its JSON form,
   * with the report's earlier scripts, would not fit one Evidence record.
   */
  text_omitted: z.enum(["exceeds-evidence-size"]).nullable(),
});

const autoitContainerSchema = z.strictObject({
  /** Where the AU3 container starts. */
  location: z.enum(["rcdata-script", "overlay", "file-start"]),
  /** Artifact file offset of the container magic. */
  offset: uint,
  /** Container bytes: the resource size, or the file bytes from the magic to the end. */
  bytes: uint,
  /** The 4 bytes after `AU3!`, as ASCII when printable. */
  subtype: z.string().min(1),
  subtype_hex: z.string().regex(/^[0-9a-f]{8}$/),
});

export const COMPILED_SCRIPT_UNKNOWN_REASONS = [
  "no_markers",
  "packed",
  "conflicting_markers",
] as const;

/** Report fields without the cross-field checks, for projections that pick them. */
export const autoitAutohotkeyFieldsSchema = z.strictObject({
  artifact: z.strictObject({
    path: localPathStringSchema,
    sha256: digestSchema,
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  format: z.enum(["pe", "a3x"]),
  architecture: z.enum(BINARY_ARCHITECTURES).nullable(),
  verdict: z.strictObject({
    status: z.enum(["identified", "unknown"]),
    compiler: z.enum(["autohotkey", "autoit"]).nullable(),
    unknown_reason: z.enum(COMPILED_SCRIPT_UNKNOWN_REASONS).nullable(),
    basis: z.string().min(1),
  }),
  autohotkey_scripts: z.array(autohotkeyScriptSchema),
  autoit_containers: z.array(autoitContainerSchema),
  /** UPX or MPRESS section names; a packed image's resources are compressed. */
  packer_sections: z.array(z.string().min(1)),
  limitations: z.array(z.string().min(1)).min(1),
});

export const autoitAutohotkeySchema = autoitAutohotkeyFieldsSchema.superRefine(
  (report, context) => {
    const expected = classifyCompiledScript(report);
    if (
      expected.status !== report.verdict.status ||
      expected.compiler !== report.verdict.compiler ||
      expected.basis !== report.verdict.basis ||
      expected.unknown_reason !== report.verdict.unknown_reason
    )
      context.addIssue({
        code: "custom",
        path: ["verdict"],
        message:
          "Verdict does not follow from the reported scripts and containers",
      });
    if (report.format === "a3x" && report.autohotkey_scripts.length > 0)
      context.addIssue({
        code: "custom",
        path: ["autohotkey_scripts"],
        message: "An .a3x file carries no PE resources",
      });
    for (const [index, script] of report.autohotkey_scripts.entries())
      if (
        (script.encoding === "utf-8" && script.text_omitted === null) !==
          (script.text !== null) ||
        (script.encoding === "not-utf-8" && script.text_omitted !== null)
      )
        context.addIssue({
          code: "custom",
          path: ["autohotkey_scripts", index, "text"],
          message:
            "Text is present exactly when the script decodes as UTF-8 and is not omitted",
        });
  },
);

export type AutoitAutohotkeyReport = z.infer<typeof autoitAutohotkeySchema>;
export type AutohotkeyScript =
  AutoitAutohotkeyReport["autohotkey_scripts"][number];
export type AutoitContainer =
  AutoitAutohotkeyReport["autoit_containers"][number];
export type CompiledScriptVerdict = AutoitAutohotkeyReport["verdict"];

/**
 * The verdict follows from the payloads alone: AutoHotkey scripts, AutoIt
 * containers, both (conflicting), or neither (packed when a packer's sections
 * are present, since a packer compresses the resources).
 */
export const classifyCompiledScript = (
  report: Pick<
    AutoitAutohotkeyReport,
    "autohotkey_scripts" | "autoit_containers" | "packer_sections"
  >,
): CompiledScriptVerdict => {
  const ahk = report.autohotkey_scripts.length;
  const au3 = report.autoit_containers.length;
  if (ahk > 0 && au3 > 0)
    return {
      status: "unknown",
      compiler: null,
      unknown_reason: "conflicting_markers",
      basis: `Found ${String(ahk)} AutoHotkey script resource(s) and ${String(au3)} AutoIt container(s).`,
    };
  if (ahk > 0)
    return {
      status: "identified",
      compiler: "autohotkey",
      unknown_reason: null,
      basis: `Found ${String(ahk)} AutoHotkey script resource(s).`,
    };
  if (au3 > 0)
    return {
      status: "identified",
      compiler: "autoit",
      unknown_reason: null,
      basis: `Found ${String(au3)} AutoIt AU3 container(s).`,
    };
  return report.packer_sections.length > 0
    ? {
        status: "unknown",
        compiler: null,
        unknown_reason: "packed",
        basis: `No script payload was found, and the image has packer sections (${report.packer_sections.join(", ")}) that compress resources; unpack it and inspect again.`,
      }
    : {
        status: "unknown",
        compiler: null,
        unknown_reason: "no_markers",
        basis: "No AutoHotkey script resource or AutoIt container was found.",
      };
};

const hasUtf8Signature = (bytes: Buffer): boolean =>
  bytes.length >= 3 &&
  bytes[0] === 0xef &&
  bytes[1] === 0xbb &&
  bytes[2] === 0xbf;

/**
 * The version from Ahk2Exe's first line, read from the leading bytes alone:
 * the line is ASCII, so an undecodable byte later in the script does not hide
 * it. `bytes` may be just the first AUTOHOTKEY_COMPILER_PROBE_BYTES.
 */
export const readAutohotkeyCompilerVersion = (bytes: Buffer): string | null => {
  const body = hasUtf8Signature(bytes) ? bytes.subarray(3) : bytes;
  const line = body
    .subarray(0, AUTOHOTKEY_COMPILER_PROBE_BYTES - 3)
    .toString("latin1");
  return AUTOHOTKEY_COMPILER_LINE.exec(line)?.[1] ?? null;
};

/**
 * Script facts from one Ahk2Exe RT_RCDATA payload. UTF-8 text is kept only
 * when its JSON string fits `remainingTextCodeUnits`; otherwise `text` is null
 * and `text_omitted` says so. A UTF-8 sequence of up to three bytes decodes to
 * at least one code unit, so text that cannot fit is never decoded.
 */
export const readAutohotkeyScript = (
  bytes: Buffer,
  remainingTextCodeUnits = AUTOHOTKEY_TEXT_JSON_CODE_UNITS,
): Pick<
  AutohotkeyScript,
  "compiler_version" | "utf8_bom" | "encoding" | "text" | "text_omitted"
> => {
  const utf8Bom = hasUtf8Signature(bytes);
  // The signature is stripped here and reported as utf8_bom.
  const body = utf8Bom ? bytes.subarray(3) : bytes;
  const facts = {
    compiler_version: readAutohotkeyCompilerVersion(bytes),
    utf8_bom: utf8Bom,
  };
  if (!isStrictUtf8(body))
    return { ...facts, encoding: "not-utf-8", text: null, text_omitted: null };
  const text =
    body.length <= NODE_MAX_STRING_LENGTH &&
    Math.ceil(body.length / 3) + 2 <= remainingTextCodeUnits
      ? decodeStrictUtf8(body, "preserve")
      : null;
  return text !== null && jsonStringCodeUnits(text) <= remainingTextCodeUnits
    ? { ...facts, encoding: "utf-8", text, text_omitted: null }
    : {
        ...facts,
        encoding: "utf-8",
        text: null,
        text_omitted: "exceeds-evidence-size",
      };
};

/**
 * Text lines as an editor counts them: separated by CRLF, CR or LF, with a
 * final terminator not starting another line. One pass, no allocation.
 */
export const countTextLines = (text: string): number => {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0d) {
      if (text.charCodeAt(index + 1) === 0x0a) index += 1;
    } else if (code !== 0x0a) continue;
    if (index + 1 < text.length) lines += 1;
  }
  return lines;
};

/** The AU3 subtype after the magic, when `bytes` starts with a container header. */
export const readAu3Subtype = (
  bytes: Buffer,
): Pick<AutoitContainer, "subtype" | "subtype_hex"> | undefined => {
  if (
    bytes.length < AU3_CONTAINER_HEADER_BYTES ||
    !bytes.subarray(0, AU3_CONTAINER_MAGIC.length).equals(AU3_CONTAINER_MAGIC)
  )
    return undefined;
  const subtype = bytes.subarray(
    AU3_CONTAINER_MAGIC.length,
    AU3_CONTAINER_HEADER_BYTES,
  );
  const printable = subtype.every((byte) => byte >= 0x20 && byte < 0x7f);
  const hex = subtype.toString("hex");
  return {
    subtype: printable ? subtype.toString("latin1") : hex,
    subtype_hex: hex,
  };
};
