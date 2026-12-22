import { z } from "zod";

import { byteToHex } from "../../kernel/byteToHex.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { parseJsonWithDuplicatePolicy } from "../jsonDuplicateMember.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

const count = z.int().nonnegative();
const sourceId = z.int();

const generatedSourceSchema = z.object({
  id: sourceId,
  name: z.string(),
  language: z.string(),
  contents: z.string(),
});
const codeNodeSchema = z.object({
  object: z.string(),
  sourceMap: z.string().optional(),
  generatedSources: z.array(generatedSourceSchema).optional(),
});
const compilerOutputSchema = z.object({
  sources: z.record(z.string(), z.object({ id: sourceId })),
  contracts: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const contractSchema = z.object({
  metadata: z.string().optional(),
  evm: z
    .object({ bytecode: z.unknown(), deployedBytecode: z.unknown() })
    .partial()
    .optional(),
});

const recordedSourcesSchema = z.object({
  sources: z.record(
    z.string(),
    z.object({
      urls: z.array(z.string()).optional(),
      content: z.string().optional(),
    }),
  ),
});
type RecordedSources = z.output<typeof recordedSourcesSchema>["sources"];

export const soliditySourceBindingSchema = z.strictObject({
  name: z.string(),
  binding: z.enum(["verified", "mismatch", "unverified"]),
  reason: z
    .enum([
      "unknown_source",
      "no_metadata",
      "no_recorded_content",
      "source_exceeds_hashable_size",
    ])
    .nullable(),
});
type SoliditySourceBinding = z.output<typeof soliditySourceBindingSchema>;

const mappingSchema = z.strictObject({
  pc: count,
  status: z.enum([
    "mapped",
    "compiler_internal",
    "unknown_source_id",
    "invalid_entry",
    "not_instruction_start",
    "beyond_map",
    "out_of_range",
    "association_mismatch",
  ]),
  instruction: z
    .strictObject({
      index: count,
      start_pc: count,
      end_pc: count,
      opcode: z.string().regex(/^0x[0-9a-f]{2}$/),
    })
    .nullable(),
  jump: z.enum(["i", "o", "-"]).nullable(),
  modifier_depth: count.nullable(),
  span: z
    .strictObject({ source_id: sourceId, start: z.int(), length: z.int() })
    .nullable(),
  source: z
    .strictObject({
      name: z.string(),
      kind: z.enum(["original", "generated"]),
      language: z.string().nullable(),
      span_status: z.enum([
        "verified",
        "source_unverified",
        "out_of_range",
        "not_char_boundary",
      ]),
      line: z.int().positive().nullable(),
      snippet: z
        .strictObject({ text: z.string(), truncated: z.boolean() })
        .nullable(),
    })
    .nullable(),
});
export type SoliditySourceMapping = z.output<typeof mappingSchema>;

export const soliditySourceMapDecodingSchema = z.strictObject({
  bytecode: z.strictObject({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: count,
  }),
  association: z.enum(["aligned", "mismatch"]),
  generated_sources: z.enum(["present", "none", "not_requested"]),
  coverage: z.strictObject({
    entries: count,
    instructions: count,
    mapped: count,
    compiler_internal: count,
    unknown_source_id: count,
    invalid_entry: count,
    bytes_beyond_map: count,
    truncated_push: z.boolean(),
  }),
  sources: z.array(soliditySourceBindingSchema),
  mappings: z.array(mappingSchema),
});
export type SoliditySourceMapDecoding = z.output<
  typeof soliditySourceMapDecodingSchema
>;

export type SoliditySourceMapFailure =
  | { readonly kind: "malformed_artifact"; readonly detail: string }
  | {
      readonly kind: "contract_not_found";
      readonly available: readonly string[];
    }
  | {
      readonly kind:
        | "code_not_requested"
        | "source_map_not_requested"
        | "no_bytecode"
        | "unlinked_bytecode"
        | "eof_bytecode";
    };

export interface SoliditySourceMapRequest {
  readonly sourceUnit: string;
  readonly contract: string;
  readonly code: "creation" | "deployed";
  readonly pcs: readonly number[];
  readonly suppliedSources: ReadonlyMap<string, Uint8Array>;
  readonly ipfsCid: (content: Uint8Array) => string | undefined;
  readonly maxSnippetBytes: number;
}

interface CodeNode {
  readonly metadata: string | undefined;
  readonly code: Uint8Array;
  readonly sourceMap: string;
  readonly generatedSources:
    | readonly z.output<typeof generatedSourceSchema>[]
    | undefined;
}

interface Instruction {
  readonly start: number;
  readonly end: number;
  readonly opcode: number;
}

interface MapEntry {
  readonly start: number;
  readonly length: number;
  readonly sourceId: number;
  readonly jump: "i" | "o" | "-";
  readonly modifierDepth: number | null;
}

interface Source {
  readonly name: string;
  readonly kind: "original" | "generated";
  readonly language: string | null;
  readonly bytes: Uint8Array | undefined;
}

const malformed = (
  error: z.ZodError,
): Result<never, SoliditySourceMapFailure> =>
  err({ kind: "malformed_artifact", detail: z.prettifyError(error) });

const ownValue = <T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

const decodeObject = (
  object: string,
): Result<Uint8Array, SoliditySourceMapFailure> => {
  if (object.length === 0) return err({ kind: "no_bytecode" });
  if (object.includes("__")) return err({ kind: "unlinked_bytecode" });
  if (object.length % 2 !== 0 || /[^0-9a-f]/iu.test(object))
    return err({
      kind: "malformed_artifact",
      detail: "The bytecode object is not complete hexadecimal byte pairs.",
    });
  const code = Buffer.from(object, "hex");
  return code[0] === 0xef && code[1] === 0x00
    ? err({ kind: "eof_bytecode" })
    : ok(code);
};

const selectCodeNode = (
  contracts: z.output<typeof compilerOutputSchema>["contracts"],
  request: SoliditySourceMapRequest,
): Result<CodeNode, SoliditySourceMapFailure> => {
  const contract = ownValue(
    ownValue(contracts, request.sourceUnit) ?? {},
    request.contract,
  );
  if (contract === undefined)
    return err({
      kind: "contract_not_found",
      available: Object.entries(contracts).flatMap(([unit, named]) =>
        Object.keys(named).map((name) => `${unit}:${name}`),
      ),
    });
  const parsed = contractSchema.safeParse(contract);
  if (!parsed.success) return malformed(parsed.error);
  const selected =
    request.code === "creation"
      ? parsed.data.evm?.bytecode
      : parsed.data.evm?.deployedBytecode;
  if (selected === undefined) return err({ kind: "code_not_requested" });
  const node = codeNodeSchema.safeParse(selected);
  if (!node.success) return malformed(node.error);
  const code = decodeObject(node.data.object);
  if (!code.ok) return code;
  if (node.data.sourceMap === undefined)
    return err({ kind: "source_map_not_requested" });
  return ok({
    metadata: parsed.data.metadata,
    code: code.value,
    sourceMap: node.data.sourceMap,
    generatedSources: node.data.generatedSources,
  });
};

const integer = (text: string | undefined): number | null => {
  if (text === undefined || !/^-?[0-9]+$/u.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
};

const parseEntry = (
  fields: readonly (string | undefined)[],
): MapEntry | null => {
  const [startText, lengthText, sourceText, jump, depthText] = fields;
  const start = integer(startText);
  const length = integer(lengthText);
  const source = integer(sourceText);
  const modifierDepth = depthText === undefined ? null : integer(depthText);
  if (
    start === null ||
    length === null ||
    source === null ||
    source < -1 ||
    (jump !== "i" && jump !== "o" && jump !== "-") ||
    (depthText !== undefined && (modifierDepth === null || modifierDepth < 0))
  )
    return null;
  return { start, length, sourceId: source, jump, modifierDepth };
};

const decodeEntries = (sourceMap: string): (MapEntry | null)[] => {
  if (sourceMap === "") return [];
  let inherited: readonly (string | undefined)[] = [];
  return sourceMap.split(";").map((text) => {
    const fields = text.split(":");
    inherited = Array.from(
      { length: 5 },
      (_, index) => fields[index] || inherited[index],
    );
    return fields.length > 5 ? null : parseEntry(inherited);
  });
};

const IPFS_URL = "dweb:/ipfs/";
const PUSH0 = 0x5f;
const PUSH32 = 0x7f;

const walkInstructions = (code: Uint8Array, maximum: number): Instruction[] => {
  const instructions: Instruction[] = [];
  for (let pc = 0; pc < code.length && instructions.length < maximum;) {
    const opcode = code[pc]!;
    const width = opcode > PUSH0 && opcode <= PUSH32 ? opcode - PUSH0 : 0;
    const end = pc + 1 + width;
    instructions.push({ start: pc, end, opcode });
    pc = end;
  }
  return instructions;
};

const locatePcs = (
  instructions: readonly Instruction[],
  pcs: readonly number[],
): ReadonlyMap<number, number> => {
  const wanted = new Set(pcs);
  const located = new Map<number, number>();
  for (const [index, { start, end }] of instructions.entries())
    for (let pc = start; pc < end; pc += 1)
      if (wanted.has(pc)) located.set(pc, index);
  return located;
};

const recordedSources = (
  metadata: string | undefined,
): RecordedSources | undefined => {
  if (metadata === undefined) return undefined;
  const parsed = parseJsonWithDuplicatePolicy(metadata, "reject");
  return parsed.ok
    ? recordedSourcesSchema.safeParse(parsed.value).data?.sources
    : undefined;
};

const bindSource = (
  [name, bytes]: readonly [string, Uint8Array],
  sources: z.output<typeof compilerOutputSchema>["sources"],
  recorded: RecordedSources | undefined,
  ipfsCid: SoliditySourceMapRequest["ipfsCid"],
): SoliditySourceBinding => {
  const unverified = (
    reason: SoliditySourceBinding["reason"],
  ): SoliditySourceBinding => ({ name, binding: "unverified", reason });
  const compared = (matches: boolean): SoliditySourceBinding => ({
    name,
    binding: matches ? "verified" : "mismatch",
    reason: null,
  });
  if (!Object.hasOwn(sources, name)) return unverified("unknown_source");
  if (recorded === undefined) return unverified("no_metadata");
  const { content, urls = [] } = ownValue(recorded, name) ?? {};
  if (content !== undefined)
    return compared(Buffer.from(content, "utf8").equals(bytes));
  const links = urls.filter((url) => url.startsWith(IPFS_URL));
  if (links.length === 0) return unverified("no_recorded_content");
  const cid = ipfsCid(bytes);
  return cid === undefined
    ? unverified("source_exceeds_hashable_size")
    : compared(links.includes(`${IPFS_URL}${cid}`));
};

const indexSources = (
  sources: z.output<typeof compilerOutputSchema>["sources"],
  generated: CodeNode["generatedSources"],
  verified: ReadonlyMap<string, Uint8Array>,
): ReadonlyMap<number, Source> =>
  new Map<number, Source>([
    ...(generated ?? []).map(({ id, name, language, contents }) => {
      const bytes = Buffer.from(contents, "utf8");
      return [id, { name, kind: "generated", language, bytes }] as const;
    }),
    ...Object.entries(sources).map(
      ([name, { id }]) =>
        [
          id,
          {
            name,
            kind: "original",
            language: null,
            bytes: verified.get(name),
          },
        ] as const,
    ),
  ]);

const entryStatus = (
  entry: MapEntry | null,
  sources: ReadonlyMap<number, Source>,
) => {
  if (entry === null) return "invalid_entry";
  if (entry.sourceId === -1) return "compiler_internal";
  return sources.has(entry.sourceId) ? "mapped" : "unknown_source_id";
};

const lineAt = (bytes: Uint8Array, offset: number): number => {
  let line = 1;
  for (
    let next = bytes.indexOf(0x0a);
    next !== -1 && next < offset;
    next = bytes.indexOf(0x0a, next + 1)
  )
    line += 1;
  return line;
};

const isContinuationByte = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

const describeSource = (
  { name, kind, language, bytes }: Source,
  { start, length }: MapEntry,
  maxSnippetBytes: number,
): NonNullable<SoliditySourceMapping["source"]> => {
  const without = (
    span_status: "source_unverified" | "out_of_range" | "not_char_boundary",
  ) => ({ name, kind, language, span_status, line: null, snippet: null });
  if (bytes === undefined) return without("source_unverified");
  const end = start + length;
  if (start < 0 || length < 0 || end > bytes.length)
    return without("out_of_range");
  if (isContinuationByte(bytes[start]) || isContinuationByte(bytes[end]))
    return without("not_char_boundary");
  let snippetEnd = Math.min(end, start + maxSnippetBytes);
  while (snippetEnd > start && isContinuationByte(bytes[snippetEnd]))
    snippetEnd -= 1;
  const text = decodeUtf8PreservingBomOrNull(bytes.subarray(start, snippetEnd));
  if (text === null) return without("not_char_boundary");
  return {
    name,
    kind,
    language,
    span_status: "verified",
    line: lineAt(bytes, start),
    snippet: { text, truncated: snippetEnd < end },
  };
};

const generatedSourcesStatus = (
  generated: CodeNode["generatedSources"],
): SoliditySourceMapDecoding["generated_sources"] => {
  if (generated === undefined) return "not_requested";
  return generated.length === 0 ? "none" : "present";
};

export const decodeSoliditySourceMap = (
  compilerOutput: unknown,
  request: SoliditySourceMapRequest,
): Result<SoliditySourceMapDecoding, SoliditySourceMapFailure> => {
  const output = compilerOutputSchema.safeParse(compilerOutput);
  if (!output.success) return malformed(output.error);
  const node = selectCodeNode(output.data.contracts, request);
  if (!node.ok) return node;
  const { metadata, code, sourceMap, generatedSources } = node.value;
  const entries = decodeEntries(sourceMap);
  const instructions = walkInstructions(code, entries.length);
  const recorded = recordedSources(metadata);
  const bindings = [...request.suppliedSources].map((supplied) =>
    bindSource(supplied, output.data.sources, recorded, request.ipfsCid),
  );
  const verified = new Map(
    [...request.suppliedSources].filter(
      (_, index) => bindings[index]?.binding === "verified",
    ),
  );
  const sources = indexSources(output.data.sources, generatedSources, verified);
  const located = locatePcs(instructions, request.pcs);
  const aligned = instructions.length === entries.length;
  const mappedEnd = instructions.at(-1)?.end ?? 0;

  const mapPc = (pc: number): SoliditySourceMapping => {
    const row = (
      status: SoliditySourceMapping["status"],
      facts: Partial<SoliditySourceMapping> = {},
    ): SoliditySourceMapping => ({
      pc,
      status,
      instruction: null,
      jump: null,
      modifier_depth: null,
      span: null,
      source: null,
      ...facts,
    });
    if (pc >= code.length) return row("out_of_range");
    if (!aligned) return row("association_mismatch");
    const index = located.get(pc);
    if (index === undefined) return row("beyond_map");
    const { start, end, opcode } = instructions[index]!;
    const instruction = {
      index,
      start_pc: start,
      end_pc: Math.min(end, code.length),
      opcode: `0x${byteToHex(opcode)}`,
    };
    if (pc !== start) return row("not_instruction_start", { instruction });
    const entry = entries[index] ?? null;
    const status = entryStatus(entry, sources);
    if (entry === null) return row(status, { instruction });
    const source = sources.get(entry.sourceId);
    return row(status, {
      instruction,
      jump: entry.jump,
      modifier_depth: entry.modifierDepth,
      span:
        entry.sourceId === -1
          ? null
          : {
              source_id: entry.sourceId,
              start: entry.start,
              length: entry.length,
            },
      source:
        source === undefined
          ? null
          : describeSource(source, entry, request.maxSnippetBytes),
    });
  };

  const statuses = {
    mapped: 0,
    compiler_internal: 0,
    unknown_source_id: 0,
    invalid_entry: 0,
  };
  for (const entry of entries) statuses[entryStatus(entry, sources)] += 1;

  return ok({
    bytecode: { sha256: sha256Hex(code), bytes: code.length },
    association: aligned ? "aligned" : "mismatch",
    generated_sources: generatedSourcesStatus(generatedSources),
    coverage: {
      entries: entries.length,
      instructions: instructions.length,
      ...statuses,
      bytes_beyond_map: Math.max(0, code.length - mappedEnd),
      truncated_push: mappedEnd > code.length,
    },
    sources: bindings,
    mappings: request.pcs.map(mapPc),
  });
};
