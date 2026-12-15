import { createHash } from "node:crypto";

import type { DecompileDirectoryFunctionRecord } from "../../contracts/decompileDirectory.js";
import type { PseudocodeRepresentation } from "../../domain/native/pseudocodeRepresentation.js";
import type { ExportIdentity } from "./exportTree.js";

export interface FunctionBodyFact {
  readonly available: false;
  readonly reason: string;
}

export interface FunctionBodyRanges {
  readonly available: true;
  readonly ranges: readonly { readonly start: string; readonly end: string }[];
  readonly non_contiguous: boolean;
}

export type FunctionBody = FunctionBodyFact | FunctionBodyRanges;

/** Line-comment header plus the provider text. A block comment would close early inside pseudocode. */
export const encodeFunctionFile = (input: {
  readonly procedure: {
    readonly address: string;
    readonly name: string | null;
  };
  readonly body: FunctionBody;
  readonly identity: ExportIdentity;
  readonly providerSource?: DecompileDirectoryFunctionRecord["provider_source"];
  readonly pseudocodeRepresentation?: PseudocodeRepresentation | undefined;
  readonly limitations: readonly string[];
  readonly pseudocode: string;
}) => {
  const commonHeader = [
    "// rea decompile_all",
    `// name: ${headerValue(input.procedure.name ?? "")}`,
    `// address: ${headerValue(input.procedure.address)}`,
    ...bodyLines(input.body),
    `// provider: ${headerValue(providerLine(input.identity))}`,
    `// analysis_profile: ${input.identity.analysisProfileDigest ?? "unavailable"}`,
  ].join("\n");
  const representationHeader = [
    `// pseudocode_language: ${headerValue(input.pseudocodeRepresentation?.language ?? "unavailable")}`,
    `// pseudocode_representation: ${headerValue(input.pseudocodeRepresentation?.representation ?? "unavailable")}`,
    `// pseudocode_source: ${headerValue(pseudocodeSourceLine(input.providerSource))}`,
  ].join("\n");
  const limitations = limitationLines(input.limitations).join("\n");
  const disclosure = "// pseudocode: provider-specific; not original source";
  const header =
    `${commonHeader}\n${representationHeader}\n${limitations}\n${disclosure}` +
    "; .c extension is resume-stable path naming only and does not establish C syntax";
  const bodyOffset = Buffer.byteLength(header) + 2;
  const bytes = Buffer.from(`${header}\n\n${input.pseudocode}`, "utf8");
  return {
    bytes,
    // Only an existing file on resume needs the old header digest. Reuse the body bytes.
    legacyDigest: () =>
      createHash("sha256")
        .update(`${commonHeader}\n${limitations}\n${disclosure}\n\n`)
        .update(bytes.subarray(bodyOffset))
        .digest("hex"),
  };
};

export const bodyRecord = (
  body: FunctionBody,
): DecompileDirectoryFunctionRecord["body"] =>
  body.available
    ? {
        available: true,
        ranges: body.ranges.map((range) => ({
          start: range.start,
          end: range.end,
        })),
        non_contiguous: body.non_contiguous,
      }
    : { available: false, reason: body.reason };

const bodyLines = (body: FunctionBody): readonly string[] =>
  body.available
    ? [
        "// body: available",
        ...body.ranges.map(
          (range) =>
            `// range: ${headerValue(range.start)}-${headerValue(range.end)} inclusive`,
        ),
        `// non_contiguous: ${body.non_contiguous ? "true" : "false"}`,
      ]
    : ["// body: unavailable", `// body_reason: ${headerValue(body.reason)}`];

const limitationLines = (limitations: readonly string[]): readonly string[] => {
  let joined = "";
  for (const limitation of limitations) {
    const value = headerValue(limitation);
    if (value.length === 0) continue;
    joined += `${joined.length === 0 ? "" : "; "}${value}`;
    if (joined.length > 4_000) break;
  }
  if (joined.length <= 4_000)
    return [`// limitations: ${joined.length === 0 ? "none" : joined}`];
  return [
    `// limitations: ${joined.slice(0, 4_000)}`,
    "// limitations_truncated: true; decompile-index.json keeps the complete list",
  ];
};

const providerLine = (identity: ExportIdentity): string =>
  `${identity.provider.name} ${identity.provider.version ?? "unknown"} (${identity.provider.id})`;

const pseudocodeSourceLine = (
  source: DecompileDirectoryFunctionRecord["provider_source"],
): string =>
  source?.status === "reported" ? source.source.kind : "unavailable";

/** Keep a provider string on one header line without control characters. */
const headerValue = (value: string): string =>
  value
    .slice(0, 2_000)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ");
