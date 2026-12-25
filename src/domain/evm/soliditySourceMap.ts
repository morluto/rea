import { z } from "zod";

import { byteToHex } from "../../kernel/byteToHex.js";
import { asRecord, isRecord, ownField } from "../../kernel/isRecord.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { BoundedListCollector, type BoundedList } from "../boundedList.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

const IPFS_URL = "dweb:/ipfs/";
const LISTED_CONTRACTS = 20;

const count = z.int().nonnegative();
const sourceId = z.int().nonnegative();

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
const recordSchema = z.custom<Readonly<Record<string, unknown>>>(
  isRecord,
  "Expected an object",
);
const compilerOutputSchema = z.object({
  sources: recordSchema,
  contracts: recordSchema,
});
const contractSchema = z.object({
  metadata: z.string().optional(),
  evm: z
    .object({ bytecode: z.unknown(), deployedBytecode: z.unknown() })
    .partial()
    .optional(),
});

const recordedSourceSchema = z.object({
  urls: z.array(z.string()).optional(),
  content: z.string().optional(),
});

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
    "truncated_instruction",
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
        "association_unverified",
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
  artifact_binding: z.enum(["matched", "unverified"]),
  generated_sources: z.enum(["present", "none", "not_reported"]),
  coverage: z.strictObject({
    entries: count,
    instructions: count,
    mapped: count,
    compiler_internal: count,
    unknown_source_id: count,
    invalid_entry: count,
    truncated_instruction: count,
    bytes_beyond_map: count,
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
      readonly available: BoundedList<string>;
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
  readonly artifactBinding: SoliditySourceMapDecoding["artifact_binding"];
  readonly pcs: readonly number[];
  readonly suppliedSources: ReadonlyMap<string, Uint8Array>;
  readonly ipfsCid: (content: Uint8Array) => string | undefined;
  readonly maxSnippetBytes: number;
  readonly checkpoint: () => Promise<void>;
  readonly parseMetadata: (text: string) => Promise<unknown>;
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
  readonly index: number;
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

interface LocatedPc {
  readonly instruction: Instruction;
  readonly entry: MapEntry | null;
}

interface Source {
  readonly name: string;
  readonly kind: "original" | "generated";
  readonly language: string | null;
  readonly bytes: Uint8Array | undefined;
}

interface SourceIndex {
  readonly has: (id: number) => boolean;
  readonly get: (id: number) => Source | undefined;
}

const malformed = (
  error: z.ZodError,
): Result<never, SoliditySourceMapFailure> =>
  err({ kind: "malformed_artifact", detail: z.prettifyError(error) });

const listContracts = (
  contracts: Readonly<Record<string, unknown>>,
): BoundedList<string> => {
  const listed = new BoundedListCollector<string>(LISTED_CONTRACTS);
  for (const unit of Object.keys(contracts))
    for (const name of Object.keys(asRecord(contracts[unit]) ?? {}))
      listed.push(`${unit}:${name}`);
  return listed.toList();
};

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
  contracts: Readonly<Record<string, unknown>>,
  request: SoliditySourceMapRequest,
): Result<CodeNode, SoliditySourceMapFailure> => {
  const contract = ownField(
    asRecord(ownField(contracts, request.sourceUnit)) ?? {},
    request.contract,
  );
  if (contract === undefined)
    return err({
      kind: "contract_not_found",
      available: listContracts(contracts),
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

function* readEntries(sourceMap: string): Generator<MapEntry | null> {
  if (sourceMap === "") return;
  let inherited: readonly (string | undefined)[] = [];
  let entry: MapEntry | null = null;
  for (let start = 0; start <= sourceMap.length;) {
    const separator = sourceMap.indexOf(";", start);
    const end = separator === -1 ? sourceMap.length : separator;
    let extraFields = false;
    if (end > start) {
      const fields = sourceMap.slice(start, end).split(":", 6);
      const previous = inherited;
      inherited = Array.from(
        { length: 5 },
        (_, index) => fields[index] || previous[index],
      );
      entry = parseEntry(inherited);
      extraFields = fields.length > 5;
    }
    yield extraFields ? null : entry;
    start = end + 1;
  }
}

const PUSH0 = 0x5f;
const PUSH32 = 0x7f;
const ENTRIES_PER_CHECKPOINT = 65_536;
const BYTES_PER_CHECKPOINT = 1024 * 1024;
const MAPPINGS_PER_CHECKPOINT = 256;

const joinEntries = async (
  { code, sourceMap }: Pick<CodeNode, "code" | "sourceMap">,
  sources: SourceIndex,
  { pcs, checkpoint }: Pick<SoliditySourceMapRequest, "pcs" | "checkpoint">,
) => {
  const wanted = new Set(pcs);
  const located = new Map<number, LocatedPc>();
  const statuses = {
    mapped: 0,
    compiler_internal: 0,
    unknown_source_id: 0,
    invalid_entry: 0,
    truncated_instruction: 0,
  };
  let entries = 0;
  let instructions = 0;
  let mappedEnd = 0;
  for (const entry of readEntries(sourceMap)) {
    if (entries > 0 && entries % ENTRIES_PER_CHECKPOINT === 0)
      await checkpoint();
    entries += 1;
    const opcode = code[mappedEnd];
    if (opcode === undefined) {
      statuses[entryStatus(entry, sources)] += 1;
      continue;
    }
    const start = mappedEnd;
    const width = opcode > PUSH0 && opcode <= PUSH32 ? opcode - PUSH0 : 0;
    mappedEnd = start + 1 + width;
    statuses[
      mappedEnd > code.length
        ? "truncated_instruction"
        : entryStatus(entry, sources)
    ] += 1;
    for (let pc = start; pc < mappedEnd; pc += 1)
      if (wanted.has(pc))
        located.set(pc, {
          instruction: { index: instructions, start, end: mappedEnd, opcode },
          entry,
        });
    instructions += 1;
  }
  return { entries, instructions, mappedEnd, statuses, located };
};

const bindSource = (
  [name, bytes]: readonly [string, Uint8Array],
  sources: Readonly<Record<string, unknown>>,
  recorded: Readonly<Record<string, unknown>> | undefined,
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
  const { content, urls = [] } =
    recordedSourceSchema.safeParse(ownField(recorded, name)).data ?? {};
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
  sources: Readonly<Record<string, unknown>>,
  generated: CodeNode["generatedSources"],
  verified: ReadonlyMap<string, Uint8Array>,
): Result<SourceIndex, SoliditySourceMapFailure> => {
  const originals = new Map<number, string>();
  const described = new Map<number, Source>();
  const ambiguous = (id: number, first: string, second: string) =>
    err({
      kind: "malformed_artifact",
      detail: `Sources ${JSON.stringify(first)} and ${JSON.stringify(second)} share id ${String(id)}, so a position cannot be attributed to one of them.`,
    } as const);
  for (const name of Object.keys(sources)) {
    const id = sourceId.safeParse(asRecord(sources[name])?.["id"]).data;
    if (id === undefined)
      return err({
        kind: "malformed_artifact",
        detail: `Source ${JSON.stringify(name)} has no nonnegative integer id.`,
      });
    const known = originals.get(id);
    if (known !== undefined) return ambiguous(id, known, name);
    originals.set(id, name);
  }
  for (const { id, name, language, contents } of generated ?? []) {
    const known = originals.get(id) ?? described.get(id)?.name;
    if (known !== undefined) return ambiguous(id, known, name);
    described.set(id, {
      name,
      kind: "generated",
      language,
      bytes: Buffer.from(contents, "utf8"),
    });
  }
  return ok({
    has: (id) => originals.has(id) || described.has(id),
    get: (id) => {
      const name = originals.get(id);
      if (name !== undefined && !described.has(id))
        described.set(id, {
          name,
          kind: "original",
          language: null,
          bytes: verified.get(name),
        });
      return described.get(id);
    },
  });
};

const entryStatus = (entry: MapEntry | null, sources: SourceIndex) => {
  if (entry === null) return "invalid_entry";
  if (entry.sourceId === -1) return "compiler_internal";
  return sources.has(entry.sourceId) ? "mapped" : "unknown_source_id";
};

type SourceLines = ReadonlyMap<Source, ReadonlyMap<number, number>>;

const countSourceLines = async (
  located: ReadonlyMap<number, LocatedPc>,
  sources: SourceIndex,
  checkpoint: SoliditySourceMapRequest["checkpoint"],
): Promise<SourceLines> => {
  const starts = new Map<Source, Set<number>>();
  for (const { entry } of located.values()) {
    const source = entry === null ? undefined : sources.get(entry.sourceId);
    if (entry === null || source?.bytes === undefined) continue;
    if (entry.start > source.bytes.length) continue;
    const known = starts.get(source);
    if (known === undefined) starts.set(source, new Set([entry.start]));
    else known.add(entry.start);
  }
  const lines = new Map<Source, ReadonlyMap<number, number>>();
  for (const [source, offsets] of starts) {
    const numbered = new Map<number, number>();
    let line = 1;
    let position = 0;
    for (const offset of [...offsets].sort((left, right) => left - right)) {
      for (; position < offset; position += 1) {
        if (source.bytes?.[position] === 0x0a) line += 1;
        if (position % BYTES_PER_CHECKPOINT === 0) await checkpoint();
      }
      numbered.set(offset, line);
    }
    lines.set(source, numbered);
  }
  return lines;
};

const isContinuationByte = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

const describeSource = (
  source: Source,
  { start, length }: MapEntry,
  maxSnippetBytes: number,
  lines: SourceLines,
  artifactBinding: SoliditySourceMapRequest["artifactBinding"],
): NonNullable<SoliditySourceMapping["source"]> => {
  const { name, kind, language, bytes } = source;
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
    span_status:
      artifactBinding === "matched" ? "verified" : "association_unverified",
    line: lines.get(source)?.get(start) ?? null,
    snippet: { text, truncated: snippetEnd < end },
  };
};

const generatedSourcesStatus = (
  generated: CodeNode["generatedSources"],
): SoliditySourceMapDecoding["generated_sources"] => {
  if (generated === undefined) return "not_reported";
  return generated.length === 0 ? "none" : "present";
};

export const decodeSoliditySourceMap = async (
  compilerOutput: unknown,
  request: SoliditySourceMapRequest,
): Promise<Result<SoliditySourceMapDecoding, SoliditySourceMapFailure>> => {
  const output = compilerOutputSchema.safeParse(compilerOutput);
  if (!output.success) return malformed(output.error);
  const node = selectCodeNode(output.data.contracts, request);
  if (!node.ok) return node;
  const { metadata, code, generatedSources } = node.value;
  const recorded =
    metadata === undefined || request.suppliedSources.size === 0
      ? undefined
      : asRecord(asRecord(await request.parseMetadata(metadata))?.["sources"]);
  const bindings: SoliditySourceBinding[] = [];
  for (const supplied of request.suppliedSources) {
    await request.checkpoint();
    bindings.push(
      bindSource(supplied, output.data.sources, recorded, request.ipfsCid),
    );
  }
  const verified = new Map(
    [...request.suppliedSources].filter(
      (_, index) => bindings[index]?.binding === "verified",
    ),
  );
  const indexed = indexSources(output.data.sources, generatedSources, verified);
  if (!indexed.ok) return indexed;
  const sources = indexed.value;
  await request.checkpoint();
  const { entries, instructions, mappedEnd, statuses, located } =
    await joinEntries(node.value, sources, request);
  const aligned = instructions === entries;
  const lines = await countSourceLines(located, sources, request.checkpoint);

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
    const found = located.get(pc);
    if (found === undefined) return row("beyond_map");
    const { entry } = found;
    const { index, start, end, opcode } = found.instruction;
    const instruction = {
      index,
      start_pc: start,
      end_pc: Math.min(end, code.length),
      opcode: `0x${byteToHex(opcode)}`,
    };
    if (pc !== start) return row("not_instruction_start", { instruction });
    if (end > code.length) return row("truncated_instruction", { instruction });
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
          : describeSource(
              source,
              entry,
              request.maxSnippetBytes,
              lines,
              request.artifactBinding,
            ),
    });
  };

  const mappings: SoliditySourceMapping[] = [];
  for (const pc of request.pcs) {
    if (mappings.length > 0 && mappings.length % MAPPINGS_PER_CHECKPOINT === 0)
      await request.checkpoint();
    mappings.push(mapPc(pc));
  }

  return ok({
    bytecode: { sha256: sha256Hex(code), bytes: code.length },
    association: aligned ? "aligned" : "mismatch",
    artifact_binding: request.artifactBinding,
    generated_sources: generatedSourcesStatus(generatedSources),
    coverage: {
      entries,
      instructions,
      ...statuses,
      bytes_beyond_map: Math.max(0, code.length - mappedEnd),
    },
    sources: bindings,
    mappings,
  });
};
