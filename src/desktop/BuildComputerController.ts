import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Buffer } from "node:buffer";

import { z } from "zod";

import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { isLowSurrogate } from "../kernel/hasUnpairedSurrogate.js";
import {
  guestFileAnswerBytes,
  guestFileAnswerCeiling,
  guestFileAnswerWorkingBytes,
} from "./AgentEnvComputer.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type {
  BuildControllerAnswer,
  ControlledComputer,
} from "../ports/BuildComputerControl.js";
import { AGENTENV_BRIDGE_SOURCES } from "./AgentEnvBridgeSources.js";

const CONTROLLER = fileURLToPath(AGENTENV_BRIDGE_SOURCES.capture);
const FETCH_BATCH_BYTES = 8 * 1024 * 1024;
export const BUILD_REA_TIMEOUT_S = 1800;

export const parseBuildComputerJson = (
  bytes: Uint8Array,
  subject: string,
): unknown => {
  try {
    return JSON.parse(decodeStrictUtf8(bytes, "preserve")) as unknown;
  } catch {
    throw new Error(`The build computer's ${subject} is not valid UTF-8 JSON.`);
  }
};

const LINUX_SINGLE_ARGUMENT_BYTES = 32 * 4096 - 1;
export const LINUX_ARGUMENT_VECTOR_BYTES = 2 * 1024 * 1024 - 256 * 1024;

const argumentVectorBytes = (argv: readonly string[]): number =>
  argv.reduce((sum, argument) => sum + Buffer.byteLength(argument) + 1, 0);

let source: Promise<string> | undefined;

const controllerArgumentPieces = (text: string): readonly string[] => {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let low = start + 1;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const bytes = Buffer.byteLength(text.slice(start, mid));
      if (bytes <= LINUX_SINGLE_ARGUMENT_BYTES) low = mid;
      else high = mid - 1;
    }
    let end = low;
    if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end -= 1;
    if (end <= start) end = Math.min(text.length, start + 1);
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
};

export const runBuildController = async (
  computer: ControlledComputer,
  command:
    | "start"
    | "mark"
    | "stop"
    | "run"
    | "list"
    | "run-begin"
    | "run-poll"
    | "run-cancel",
  argumentsJson: Readonly<Record<string, JsonValue>>,
  options: { readonly timeoutS: number; readonly signal?: AbortSignal },
): Promise<Readonly<Record<string, unknown>>> => {
  const { timeoutS, signal } = options;
  const loading = (source ??= readFile(CONTROLLER, "utf8").catch(
    (cause: unknown) => {
      if (source === loading) source = undefined;
      throw cause;
    },
  ));
  const script = await loading;
  const scriptBytes = Buffer.byteLength(script);
  if (scriptBytes > LINUX_SINGLE_ARGUMENT_BYTES)
    throw new AnalysisResourceConstraintError(
      "build controller",
      "transport",
      "The controller source exceeds Linux's per-argument limit.",
      { actual_bytes: scriptBytes, max_bytes: LINUX_SINGLE_ARGUMENT_BYTES },
      fixedAllowanceOptions(
        "The Linux single-argument transport allowance",
        "bytes",
        {
          limit: LINUX_SINGLE_ARGUMENT_BYTES,
          unit: "bytes",
          narrowing:
            "Use a REA runtime whose controller source fits in one Linux argument.",
        },
      ),
    );
  const argv = [
    "python3",
    "-I",
    "-c",
    script,
    command,
    ...controllerArgumentPieces(JSON.stringify(argumentsJson)),
  ];
  const vectorBytes = argumentVectorBytes(argv);
  if (vectorBytes > LINUX_ARGUMENT_VECTOR_BYTES)
    throw new AnalysisResourceConstraintError(
      "build controller",
      "transport",
      "The command arguments exceed Linux's transport limit (E2BIG).",
      { actual_bytes: vectorBytes, max_bytes: LINUX_ARGUMENT_VECTOR_BYTES },
      fixedAllowanceOptions(
        "The Linux command argument vector allowance",
        "bytes",
        {
          limit: LINUX_ARGUMENT_VECTOR_BYTES,
          unit: "bytes",
          narrowing:
            "Reduce the size of the request so its arguments fit the vector.",
        },
      ),
    );
  const result = await computer.exec(argv, timeoutS + 60, signal);
  const output = result.stdout.trim();
  const line = output.slice(output.lastIndexOf("\n") + 1);
  try {
    const parsed = z
      .record(z.string(), z.unknown())
      .safeParse(JSON.parse(line));
    if (parsed.success) return parsed.data;
  } catch {
    // Reported below with what the command wrote.
  }
  throw new Error(
    `REA's build controller (${command}) ${result.timed_out ? "timed out" : `exited ${String(result.exit_code)}`} without answering: ${result.stderr.slice(-2048) || result.stdout.slice(-2048)}`,
  );
};

export const answerSchema: z.ZodType<BuildControllerAnswer> = z.looseObject({
  error: z.string().optional(),
  refused: z.string().optional(),
  absent: z.boolean().optional(),
  started: z.boolean().optional(),
  pending: z.boolean().optional(),
  finished: z.boolean().optional(),
  cancelled: z.boolean().optional(),
  line: z.string().optional(),
  exited: z.int().optional(),
  timed_out: z.boolean().optional(),
  progress: z.string().optional(),
  output: z.string().optional(),
  exit_code: z.int().nullable().optional(),
  output_bytes: z.int().nonnegative().optional(),
  stdout_bytes: z.int().nonnegative().optional(),
  stderr: z.string().optional(),
  settled: z.boolean().optional(),
  apt: z
    .looseObject({ lists: z.int().nonnegative(), error: z.string().optional() })
    .optional(),
});

export const controller = async (
  computer: ControlledComputer,
  command: "start" | "mark" | "stop",
  argumentsJson: Readonly<Record<string, JsonValue>>,
  options: { readonly timeoutS: number; readonly signal: AbortSignal },
): Promise<BuildControllerAnswer> =>
  answerSchema.parse(
    await runBuildController(computer, command, argumentsJson, options),
  );

export const runRea = async (
  computer: ControlledComputer,
  argv: readonly string[],
  options: {
    readonly work: string;
    readonly stdout: string;
    readonly files?: Readonly<Record<string, string>>;
    readonly timeoutS?: number;
    readonly signal: AbortSignal;
  },
): Promise<{
  readonly stdoutBytes: number;
  readonly exitCode: number | null;
  readonly stderr: string;
}> => {
  const answer = answerSchema.parse(
    await runBuildController(
      computer,
      "run",
      {
        work: options.work,
        argv: [...argv],
        stdout: options.stdout,
        files: { ...options.files },
        timeout_s: options.timeoutS ?? BUILD_REA_TIMEOUT_S,
      },
      {
        timeoutS: options.timeoutS ?? BUILD_REA_TIMEOUT_S,
        signal: options.signal,
      },
    ),
  );
  if (answer.exit_code === undefined || answer.stdout_bytes === undefined)
    throw new Error(
      answer.error ?? `rea ${argv[0] ?? ""} did not finish in the computer.`,
    );
  return {
    stdoutBytes: answer.stdout_bytes,
    exitCode: answer.exit_code,
    stderr: answer.stderr ?? "",
  };
};

const listedSchema = z.object({ listing_bytes: z.int().nonnegative() });
const listingSchema = z.object({
  files: z.array(
    z.object({
      path: z.string().min(1),
      size: z.int().nonnegative(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    }),
  ),
  skipped: z.array(z.string()),
});

export interface FetchedFile {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

const listFolder = async (
  computer: ControlledComputer,
  folder: string,
  signal: AbortSignal | undefined,
): Promise<z.infer<typeof listingSchema>> => {
  const output = `${folder}.listing.json`;
  const { listing_bytes: bytes } = listedSchema.parse(
    await runBuildController(
      computer,
      "list",
      { root: folder, output },
      { timeoutS: 300, ...(signal === undefined ? {} : { signal }) },
    ),
  );
  const content = (await computer.homeFiles([output], bytes, signal)).get(
    output,
  );
  if (content === undefined) throw new Error(`The computer has no ${output}.`);
  return listingSchema.parse(parseBuildComputerJson(content, "file listing"));
};

interface ListedBatchFile {
  readonly path: string;
  readonly size: number;
}

const batchListedFiles = <File extends ListedBatchFile>(
  files: readonly File[],
  limits: { readonly rawBytes: number; readonly answerBytes: number },
): { files: File[]; bytes: number }[] => {
  const batches: { files: File[]; bytes: number }[] = [];
  for (const file of files) {
    const last = batches.at(-1);
    const nextBytes = (last?.bytes ?? 0) + file.size;
    const nextCount = (last?.files.length ?? 0) + 1;
    const fits =
      last !== undefined &&
      nextBytes <= limits.rawBytes &&
      guestFileAnswerBytes(nextBytes, nextCount) <= limits.answerBytes;
    if (last === undefined || !fits)
      batches.push({ files: [file], bytes: file.size });
    else {
      last.files.push(file);
      last.bytes = nextBytes;
    }
  }
  return batches;
};

const batched = (files: z.infer<typeof listingSchema>["files"]) =>
  batchListedFiles(files, {
    rawBytes: FETCH_BATCH_BYTES,
    answerBytes: guestFileAnswerWorkingBytes(guestFileAnswerCeiling()),
  });

export const fetchHomeFolder = async (
  computer: ControlledComputer,
  folder: string,
  sink: { readonly file: (file: FetchedFile) => Promise<void> },
  signal?: AbortSignal,
): Promise<{ readonly files: number; readonly bytes: number }> => {
  const listing = await listFolder(computer, folder, signal);
  if (listing.skipped.length > 0)
    throw new Error(
      `${folder} holds entries other than regular files: ${listing.skipped.join(", ")}.`,
    );
  let handed = { files: 0, bytes: 0 };
  for (const { files: batch, bytes } of batched(listing.files)) {
    const files = await computer.homeFiles(
      batch.map((file) => file.path),
      bytes,
      signal,
    );
    for (const file of batch) {
      const content = files.get(file.path);
      const sha256 = content === undefined ? undefined : sha256Hex(content);
      if (
        !file.path.startsWith(`${folder}/`) ||
        content?.length !== file.size ||
        sha256 !== file.sha256
      )
        throw new Error(
          `${file.path} is missing from the computer's answer or differs from its listing.`,
        );
      await sink.file({
        path: file.path.slice(folder.length + 1),
        bytes: content,
        sha256,
      });
      handed = { files: handed.files + 1, bytes: handed.bytes + file.size };
    }
  }
  return handed;
};
