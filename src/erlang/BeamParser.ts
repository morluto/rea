import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import {
  readAdmittedRange,
  type StableArtifactHandle,
} from "../resources/index.js";
import { NonzeroByteCounts } from "../domain/nonzeroByteCounts.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
} from "../domain/parseFailure.js";
import type {
  ErlangBeam,
  InspectErlangBeamInput,
} from "../domain/erlang/beam.js";
import { openBeamForm } from "./BeamCompression.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { isSafeByteRange } from "../kernel/isSafeByteRange.js";

const fail = (message: string): never => {
  throw malformedInput("beam", message);
};

const failTruncated = (
  message: string,
  site?: Parameters<typeof truncatedInput>[2],
): never => {
  throw truncatedInput("beam", message, site);
};

const LIMITATIONS = [
  "This workflow does not execute BEAM bytecode, inflate LitT literals, or decode Attr/CInf external-term payloads.",
  "Atom names are structural table entries; they do not authenticate the originating compiler or module checksum.",
] as const;

const STREAM_CHUNK_BYTES = 1024 * 1024;
const FOR1_MAGIC = Buffer.from("FOR1", "latin1");
const RETAINED_TABLE_CHUNKS = new Set(["AtU8", "Atom", "ExpT", "ImpT", "FunT"]);
const CODE_HEADER_BYTES = 20;

const requireRange = (
  boundary: number,
  offset: number,
  length: number,
  field: string,
  detail?: string,
): void => {
  if (!isSafeByteRange(offset, length) || offset > boundary - length)
    failTruncated(
      detail ??
        `BEAM range ${String(offset)} + ${String(length)} leaves the module.`,
      {
        offset,
        field,
        extent: {
          availableBytes: Math.max(0, boundary - offset),
          requiredBytes: length,
        },
      },
    );
};

const atomAt = (
  atoms: readonly { index: number; name: string }[] | null,
  index: number,
): string | null => {
  if (atoms === null || index < 1) return null;
  return atoms[index - 1]?.name ?? null;
};

const shortChunk = (
  chunk: RetainedBeamChunk,
  field: string,
  requiredBytes: number | bigint,
  detail: string,
): never =>
  failTruncated(detail, {
    offset: chunk.offset + 8,
    field,
    ...(requiredBytes <= Number.MAX_SAFE_INTEGER
      ? {
          extent: {
            availableBytes: chunk.payloadLength,
            requiredBytes: Number(requiredBytes),
          },
        }
      : {}),
  });

const atomLength = (
  payload: Buffer,
  at: number,
  compact: boolean,
  remainingAtoms: number,
  short: (required: number | bigint) => never,
): [length: number, next: number] => {
  if (at >= payload.length) short(at + 1 + remainingAtoms);
  const first = payload[at]!;
  if (!compact) return [first, at + 1];
  if ((first & 0x07) !== 0) fail("BEAM atom length is not a u tag.");
  let value: bigint;
  let next = at + 1;
  if ((first & 0x08) === 0) {
    value = BigInt(first >> 4);
  } else if ((first & 0x10) === 0) {
    if (next >= payload.length) short(next + 1 + remainingAtoms);
    value = BigInt(((first >> 5) << 8) | payload[next]!);
    next += 1;
  } else {
    const byteCountCode = first >> 5;
    if (byteCountCode === 7) fail("BEAM atom length encoding overflows.");
    const byteCount = byteCountCode + 2;
    if (byteCount > payload.length - next)
      short(next + byteCount + remainingAtoms);
    value = readCompactUnsignedBytes(payload, next, byteCount);
    next += byteCount;
  }
  if (value > BigInt(payload.length - next))
    short(BigInt(next + remainingAtoms) + value);
  return [Number(value), next];
};

const readCompactUnsignedBytes = (
  payload: Buffer,
  at: number,
  byteCount: number,
): bigint => {
  const maxValue = 9_223_372_036_854_775_807n;
  let value = 0n;
  for (let index = 0; index < byteCount; index += 1) {
    const byte = BigInt(payload[at + index]!);
    if (value > (maxValue - byte) >> 8n)
      fail("BEAM atom length encoding overflows.");
    value = (value << 8n) | byte;
  }
  return value;
};

const parseAtoms = (
  chunk: RetainedBeamChunk,
  maxAtoms: number,
  format: "Atom" | "AtU8",
) => {
  const { payload } = chunk;
  const short = (required: number | bigint): never =>
    shortChunk(chunk, format, required, "BEAM atom table is truncated.");
  if (payload.length < 4) short(4);
  const encoding: NonNullable<ErlangBeam["atom_encoding"]> =
    format === "AtU8" ? "utf8" : "latin1";
  const rawCount = new BinaryReader(payload, false, "beam").u32(0);
  const declared = format === "AtU8" ? rawCount | 0 : rawCount;
  const compact = format === "AtU8" && declared < 0;
  const count = compact ? -declared : declared;
  if (count > payload.length - 4) short(4 + count);
  const overBudget = count > maxAtoms;
  const atoms: NonNullable<ErlangBeam["atoms"]> = [];
  const examined = Math.min(count, maxAtoms);
  let at = 4;
  for (let index = 1; index <= examined; index += 1) {
    const [length, next] = atomLength(
      payload,
      at,
      compact,
      count - index,
      short,
    );
    if (length > payload.length - next - (count - index))
      short(next + length + count - index);
    at = next + length;
    if (overBudget) continue;
    const nameBytes = payload.subarray(next, at);
    if (encoding === "utf8" && !isUtf8(nameBytes))
      fail("BEAM atom name is not valid UTF-8.");
    atoms.push({ index, name: nameBytes.toString(encoding) });
  }
  if (overBudget)
    throw decodeLimit(
      "beam",
      `BEAM atom table exceeds the ${String(maxAtoms)}-atom budget.`,
      { name: "max_atoms", maximum: maxAtoms, required: count },
    );
  return { atoms, format, encoding, trailingBytes: payload.length - at };
};

const frameRows = (
  chunk: RetainedBeamChunk | undefined,
  field: "ExpT" | "ImpT" | "FunT",
  width: number,
  label: string,
) => {
  if (chunk === undefined) return null;
  const { payload } = chunk;
  if (payload.length < 4)
    shortChunk(chunk, field, 4, `BEAM ${label} table is truncated.`);
  const reader = new BinaryReader(payload, false, "beam");
  const count = reader.u32(0);
  const rowBytes = width * 4;
  const bytesRead = 4 + count * rowBytes;
  if (bytesRead > payload.length)
    shortChunk(chunk, field, bytesRead, `BEAM ${label} table is truncated.`);
  return { reader, count, rowBytes, trailingBytes: payload.length - bytesRead };
};

const mapRows = <Row>(
  table: ReturnType<typeof frameRows>,
  project: (reader: BinaryReader, start: number) => Row,
): Row[] | null => {
  if (table === null) return null;
  const { reader, count, rowBytes } = table;
  const rows: Row[] = [];
  for (let index = 0; index < count; index += 1)
    rows.push(project(reader, 4 + index * rowBytes));
  return rows;
};

const parseCode = (
  chunk: RetainedBeamChunk,
): NonNullable<ErlangBeam["code"]> => {
  const { payload: header, payloadLength, offset: chunkOffset } = chunk;
  if (payloadLength < CODE_HEADER_BYTES || header.length < CODE_HEADER_BYTES)
    shortChunk(
      chunk,
      "Code",
      CODE_HEADER_BYTES,
      "BEAM Code chunk is truncated.",
    );
  const reader = new BinaryReader(header, false, "beam");
  const infoSize = reader.u32(0);
  if (infoSize < 16 || infoSize > payloadLength - 4)
    fail("BEAM Code header size is invalid.");
  const instructionsOffset = 4 + infoSize;
  return {
    instruction_set: reader.u32(4),
    opcode_max: reader.u32(8),
    labels: reader.u32(12),
    functions: reader.u32(16),
    extra_header_bytes: infoSize - 16,
    instructions: {
      offset: chunkOffset + 8 + instructionsOffset,
      bytes: payloadLength - instructionsOffset,
    },
  };
};

interface RetainedBeamChunk {
  readonly payload: Buffer;
  readonly payloadLength: number;
  readonly offset: number;
}

const beamLimitations = (
  paddingLimitations: readonly string[],
  formEnd: number,
  trailingBytes: number,
  tableTails: readonly (readonly [string | null, number])[],
) => {
  const unexamined: string[] = [...paddingLimitations];
  if (trailingBytes > 0)
    unexamined.push(
      `The declared FOR1 form ends at offset ${String(formEnd)}; ${String(trailingBytes)} trailing ${trailingBytes === 1 ? "byte was" : "bytes were"} not examined.`,
    );
  for (const [name, extra] of tableTails) {
    if (extra > 0)
      unexamined.push(
        `The selected ${name} table has ${String(extra)} trailing ${extra === 1 ? "byte that was" : "bytes that were"} not examined.`,
      );
  }
  return unexamined;
};

export const parseErlangBeamFromHandle = async (
  stored: StableArtifactHandle,
  artifact: ErlangBeam["artifact"],
  input: InspectErlangBeamInput,
): Promise<ErlangBeam> => {
  const form = await openBeamForm(stored, input);
  try {
    return await parseBeamForm(form, artifact, input);
  } catch (cause) {
    if (
      form.decompressed === undefined ||
      !(cause instanceof ParseFailureError)
    )
      throw cause;
    const failure = cause.failure;
    throw new ParseFailureError(
      {
        ...failure,
        detail: `Decompressed BEAM module. ${failure.detail}`,
        ...(failure.offset === undefined
          ? {}
          : { offsetSpace: "decompressed" }),
      },
      { cause },
    );
  }
};

const parseBeamForm = async (
  {
    handle,
    decompressed,
    limitations: storageLimitations,
  }: Awaited<ReturnType<typeof openBeamForm>>,
  artifact: ErlangBeam["artifact"],
  input: InspectErlangBeamInput,
): Promise<ErlangBeam> => {
  const { formSize, formEnd, chunks, payloads, paddingLimitations } =
    await readBeamLayout(handle, input);
  const utf8AtomChunk = payloads.get("AtU8");
  const legacyAtomChunk = payloads.get("Atom");
  const atomTable =
    utf8AtomChunk !== undefined &&
    (utf8AtomChunk.payload.length > 0 || legacyAtomChunk === undefined)
      ? parseAtoms(utf8AtomChunk, input.max_atoms, "AtU8")
      : legacyAtomChunk === undefined
        ? null
        : parseAtoms(legacyAtomChunk, input.max_atoms, "Atom");
  const atoms = atomTable?.atoms ?? null;
  const exportTable = frameRows(payloads.get("ExpT"), "ExpT", 3, "export");
  const importTable = frameRows(payloads.get("ImpT"), "ImpT", 3, "import");
  const lambdaChunk = payloads.get("FunT");
  const lambdaTable = frameRows(
    lambdaChunk?.payloadLength === 0 ? undefined : lambdaChunk,
    "FunT",
    6,
    "lambda",
  );
  const tableRows =
    (exportTable?.count ?? 0) +
    (importTable?.count ?? 0) +
    (lambdaTable?.count ?? 0);
  if (tableRows > input.max_table_rows)
    throw decodeLimit(
      "beam",
      `BEAM tables hold ${String(tableRows)} rows, above max_table_rows (${String(input.max_table_rows)}).`,
      {
        name: "max_table_rows",
        maximum: input.max_table_rows,
        required: tableRows,
      },
    );
  const readFunctionRow = (reader: BinaryReader, start: number) => {
    const functionIndex = reader.u32(start);
    return {
      function_index: functionIndex,
      function: atomAt(atoms, functionIndex),
      arity: reader.u32(start + 4),
      label: reader.u32(start + 8),
    };
  };
  const exports = mapRows(exportTable, readFunctionRow);
  const imports = mapRows(importTable, (reader, start) => {
    const moduleIndex = reader.u32(start);
    const functionIndex = reader.u32(start + 4);
    return {
      module_index: moduleIndex,
      module: atomAt(atoms, moduleIndex),
      function_index: functionIndex,
      function: atomAt(atoms, functionIndex),
      arity: reader.u32(start + 8),
    };
  });
  const lambdas = mapRows(lambdaTable, (reader, start) => ({
    ...readFunctionRow(reader, start),
    index: reader.u32(start + 12),
    free_vars: reader.u32(start + 16),
    old_unique: reader.u32(start + 20),
  }));
  const codeChunk = payloads.get("Code");
  const code = codeChunk === undefined ? null : parseCode(codeChunk);
  const trailingBytes = handle.size - formEnd;
  const tableTails = [
    [atomTable?.format ?? null, atomTable?.trailingBytes ?? 0],
    ["ExpT", exportTable?.trailingBytes ?? 0],
    ["ImpT", importTable?.trailingBytes ?? 0],
    ["FunT", lambdaTable?.trailingBytes ?? 0],
  ] as const;
  const unexamined = [
    ...storageLimitations,
    ...beamLimitations(paddingLimitations, formEnd, trailingBytes, tableTails),
  ];
  return {
    artifact,
    ...(decompressed === undefined ? {} : { decompressed }),
    form: { location: { offset: 0, bytes: formEnd }, size: formSize },
    chunks,
    atoms,
    atom_encoding: atomTable?.encoding ?? null,
    exports,
    imports,
    lambdas,
    code,
    module: atoms?.[0]?.name ?? null,
    coverage: {
      status: unexamined.length > 0 ? "partial" : "complete",
      examined_chunks: chunks.length,
      atoms: atoms?.length ?? 0,
      trailing_bytes: trailingBytes,
    },
    limitations: [...LIMITATIONS, ...unexamined],
  };
};

const streamChunkDigest = async (
  read: StableArtifactHandle["readRange"],
  size: number,
  retainPrefixBytes: number,
): Promise<{ readonly sha256: string; readonly prefix: Buffer }> => {
  const hash = createHash("sha256");
  const prefix = Buffer.alloc(Math.min(size, retainPrefixBytes));
  for (let offset = 0; offset < size; offset += STREAM_CHUNK_BYTES) {
    const length = Math.min(STREAM_CHUNK_BYTES, size - offset);
    const part = await read(offset, length);
    hash.update(part);
    if (offset < prefix.length)
      part.copy(
        prefix,
        offset,
        0,
        Math.min(part.length, prefix.length - offset),
      );
  }
  return { sha256: hash.digest("hex"), prefix };
};

const readFormSize = async (handle: StableArtifactHandle): Promise<number> => {
  const magic = handle.prefix.subarray(0, Math.min(4, handle.size));
  if (!magic.equals(FOR1_MAGIC.subarray(0, magic.length)))
    fail("Expected a FOR1 IFF container.");
  requireRange(handle.size, 0, 12, "header");
  const header =
    handle.prefix.length >= 12
      ? handle.prefix.subarray(0, 12)
      : await readAdmittedRange("BEAM", handle, 0, 12);
  if (header.subarray(0, 4).toString("latin1") !== "FOR1")
    fail("Expected a FOR1 IFF container.");
  const formSize = new BinaryReader(header, false, "beam").u32(4);
  if (formSize < 4) fail("BEAM form size is shorter than the BEAM tag.");
  requireRange(handle.size, 8, formSize, "form");
  if (header.subarray(8, 12).toString("latin1") !== "BEAM")
    fail("Expected a BEAM form type.");
  return formSize;
};

const readBeamLayout = async (
  handle: StableArtifactHandle,
  input: InspectErlangBeamInput,
) => {
  const formSize = await readFormSize(handle);
  const formEnd = 8 + formSize;
  const chunks: ErlangBeam["chunks"] = [];
  const payloads = new Map<string, RetainedBeamChunk>();
  const paddingLimitations: string[] = [];
  let at = 12;
  while (at < formEnd) {
    requireRange(
      formEnd,
      at,
      8,
      "chunk_header",
      "BEAM chunk header is truncated.",
    );
    const chunkHeader = await readAdmittedRange("BEAM", handle, at, 8);
    const size = new BinaryReader(chunkHeader, false, "beam").u32(4);
    const payloadOffset = at + 8;
    if (size > formEnd - payloadOffset)
      fail("BEAM chunk payload exceeds the form.");
    const padded = payloadOffset + size + ((4 - (size % 4)) % 4);
    if (padded > formEnd) fail("BEAM chunk padding exceeds the form.");
    if (chunks.length >= input.max_chunks)
      throw decodeLimit(
        "beam",
        `BEAM form exceeds the ${String(input.max_chunks)}-chunk budget.`,
        { name: "max_chunks", maximum: input.max_chunks },
      );
    const name = chunkHeader.subarray(0, 4).toString("latin1");
    const padding = padded - payloadOffset - size;
    const read = async (offset: number, length: number) => {
      const tail = offset + length === size ? padding : 0;
      const bytes = await readAdmittedRange(
        "BEAM",
        handle,
        payloadOffset + offset,
        length + tail,
      );
      if (tail === 0) return bytes;
      const counts = new NonzeroByteCounts();
      counts.observe(bytes.subarray(length), payloadOffset + size);
      if (counts.firstNonzero !== undefined)
        paddingLimitations.push(
          `BEAM chunk at offset ${String(at)} (${name}) has ${String(counts.nonzeroBytes)} nonzero padding ${counts.nonzeroBytes === 1 ? "byte" : "bytes"} in its ${String(tail)}-byte alignment padding (first at offset ${String(counts.firstNonzero)}). Those bytes were not decoded.`,
        );
      return bytes.subarray(0, length);
    };
    let sha256: string;
    let payload: Buffer | undefined;
    if (RETAINED_TABLE_CHUNKS.has(name)) {
      payload = size === 0 ? Buffer.alloc(0) : await read(0, size);
      sha256 = sha256Hex(payload);
    } else {
      const isCode = name === "Code";
      const streamed = await streamChunkDigest(
        read,
        size,
        isCode ? CODE_HEADER_BYTES : 0,
      );
      sha256 = streamed.sha256;
      if (isCode) payload = streamed.prefix;
    }
    if (payload !== undefined)
      payloads.set(name, { payload, payloadLength: size, offset: at });
    chunks.push({
      index: chunks.length,
      name,
      location: { offset: at, bytes: padded - at },
      payload: {
        location: { offset: payloadOffset, bytes: size },
        bytes: size,
        sha256,
      },
    });
    at = padded;
  }
  return { formSize, formEnd, chunks, payloads, paddingLimitations };
};
