import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { nativeAddressCoordinateInputSchema } from "../../domain/native/nativeAddress.js";
import { readBytesFact } from "../../domain/native/nativeOperationFacts.js";
import { ok, type Result } from "../../domain/result.js";
import type {
  AnalysisExecution,
  AnalysisOperationPort,
} from "../../ports/AnalysisProvider.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import { isMachOFormat } from "../../domain/binaryTargetTypes.js";
import { executeFact } from "../AnalysisOperationFacts.js";

const CONSTANT_STRING_FLAGS: ReadonlySet<bigint> = new Set([0x7c8n, 0x7d0n]);

const WORD_BYTES: ReadonlyMap<string, 4 | 8> = new Map([
  ["arm64", 8],
  ["x86_64", 8],
  ["arm64_32", 4],
  ["arm", 4],
  ["x86", 4],
]);

export type CfStringRecordRead =
  | { readonly status: "found"; readonly address: string }
  | { readonly status: "not_a_record" }
  | { readonly status: "unread"; readonly reason: string };

const NOT_A_RECORD: CfStringRecordRead = { status: "not_a_record" };

export const readCfStringRecord = async (
  analysis: AnalysisOperationPort,
  reference: {
    readonly source: string;
    readonly text: string;
    readonly subject: AnalysisExecution["subject"];
  },
  signal?: AbortSignal,
): Promise<Result<CfStringRecordRead, AnalysisError>> => {
  const { source, subject, text } = reference;
  const word =
    subject === null || subject === undefined || !isMachOFormat(subject.format)
      ? undefined
      : WORD_BYTES.get(subject.architecture ?? "");
  if (word === undefined) return ok(NOT_A_RECORD);
  const field = nativeAddressCoordinateInputSchema.safeParse(source);
  if (!field.success)
    return ok({
      status: "unread",
      reason: `the address ${source} is not in a supported form`,
    });
  const record = field.data.offset - BigInt(word * 2);
  if (record < 0n) return ok(NOT_A_RECORD);
  const space = field.data.space === null ? "" : `${field.data.space}:`;
  const address = `${space}0x${record.toString(16)}`;
  const read = await executeFact(
    analysis,
    readBytesFact,
    { address, length: word * 4 },
    signal === undefined ? {} : { signal },
  );
  if (!read.ok) return read;
  if (!read.value.fact.complete)
    return ok({
      status: "unread",
      reason: "data next to a reference to the text is not fully readable",
    });
  const reader = BinaryReader.fromView(
    Buffer.from(read.value.fact.bytes_hex, "hex"),
    true,
    "macho",
  );
  const value = (index: number): bigint =>
    reader.word(index * word, word === 8 ? 64 : 32);
  return ok(
    CONSTANT_STRING_FLAGS.has(value(1)) && value(3) >= BigInt(text.length)
      ? { status: "found", address }
      : NOT_A_RECORD,
  );
};
