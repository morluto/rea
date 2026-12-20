import { createRequire } from "node:module";
import { addAbortListener } from "node:events";
import { Worker } from "node:worker_threads";
import {
  assertArtifactReadActive,
  yieldArtifactRead,
} from "../resources/index.js";
import {
  BinaryFormatFailure,
  BinaryResourceFailure,
  rejectMalformedBinary as rejectLzma,
} from "../domain/binaryContainer.js";
import {
  checkLzma1RangeCoderLeadIn,
  lzma1AloneFromRaw,
  type Lzma1Refusal,
} from "./Lzma1.js";
import { readLzma1AloneHeader } from "./Lzma1Header.js";

type WorkerReply =
  | {
      readonly ok: true;
      readonly buffer: ArrayBuffer;
      readonly byteLength: number;
    }
  | {
      readonly ok: false;
      readonly kind: Lzma1Refusal["kind"];
      readonly message: string;
    };

const LZMA_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
(async () => {
  const lzma = require(workerData.lzmaPath);
  const { decodeLzma1KnownSize } = await import(workerData.lzma1Url);
  const alone = Buffer.from(workerData.alone);
  const result = decodeLzma1KnownSize(
    lzma,
    alone,
    workerData.dictionaryBytes,
    workerData.expected,
  );
  if (result.ok)
    parentPort.postMessage(
      { ok: true, buffer: result.output.buffer, byteLength: result.output.length },
      [result.output.buffer],
    );
  else
    parentPort.postMessage({ ok: false, kind: result.kind, message: result.message });
})();
`;

const LZMA1_MODULE_URL = new URL(
  import.meta.url.endsWith(".ts") ? "./Lzma1.ts" : "./Lzma1.js",
  import.meta.url,
).href;

type DecodeOutcome =
  | { readonly ok: true; readonly value: Buffer }
  | { readonly ok: false; readonly cause: unknown };

const replyOutcome = (message: WorkerReply): DecodeOutcome =>
  message.ok
    ? { ok: true, value: Buffer.from(message.buffer, 0, message.byteLength) }
    : {
        ok: false,
        cause: new BinaryFormatFailure("malformed", message.message),
      };

const workerRuntimeFailure = (
  cause: Error & { readonly code?: unknown },
  expected: number,
): unknown =>
  cause.code === "ERR_WORKER_OUT_OF_MEMORY"
    ? new BinaryResourceFailure(
        "structure",
        expected,
        "Unity LZMA worker exhausted its memory",
      )
    : cause;

const decodeAloneInWorker = async (
  alone: Buffer,
  dictionaryBytes: number,
  expected: number,
  signal?: AbortSignal,
): Promise<Buffer> => {
  await yieldArtifactRead(signal);
  const lzmaPath = createRequire(import.meta.url).resolve("lzma-purejs");
  const transferable = alone.buffer as ArrayBuffer;
  return await new Promise<Buffer>((resolve, reject) => {
    let finishing = false;
    let exited = false;
    let termination: Promise<number> | undefined;
    let abortListener: Disposable | undefined;
    const disposeAbort = (): void => {
      abortListener?.[Symbol.dispose]();
      abortListener = undefined;
    };
    const worker = new Worker(LZMA_WORKER_SOURCE, {
      eval: true,
      workerData: {
        lzmaPath,
        lzma1Url: LZMA1_MODULE_URL,
        alone: transferable,
        dictionaryBytes,
        expected,
      },
      transferList: [transferable],
    });
    const terminateWorker = (): Promise<number> => {
      if (exited) return Promise.resolve(0);
      termination ??= worker.terminate();
      return termination;
    };
    const finish = (outcome: DecodeOutcome, waitForExit: boolean): void => {
      if (finishing) return;
      finishing = true;
      disposeAbort();
      const settleNow = (): void => {
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.cause);
      };
      if (!waitForExit || exited) {
        settleNow();
        return;
      }
      terminateWorker().then(
        () => {
          exited = true;
          settleNow();
        },
        (termCause: unknown) => {
          if (outcome.ok) {
            reject(termCause);
            return;
          }
          reject(
            new AggregateError(
              [outcome.cause, termCause],
              "Unity LZMA decode and worker termination both failed",
              { cause: outcome.cause },
            ),
          );
        },
      );
    };
    const onAbort = (): void => {
      let cause: unknown;
      try {
        assertArtifactReadActive(signal);
        rejectLzma("Unity LZMA worker terminated");
      } catch (caught: unknown) {
        cause = caught;
      }
      finish({ ok: false, cause }, true);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal !== undefined) abortListener = addAbortListener(signal, onAbort);
    worker.on("message", (message: WorkerReply) => {
      finish(replyOutcome(message), true);
    });
    worker.on("error", (cause: Error & { readonly code?: unknown }) => {
      finish({ ok: false, cause: workerRuntimeFailure(cause, expected) }, true);
    });
    worker.on("exit", (code: number) => {
      exited = true;
      if (finishing) return;
      let cause: unknown;
      try {
        assertArtifactReadActive(signal);
        throw new Error(
          `Unity LZMA worker exited with code ${String(code)} without returning a result`,
        );
      } catch (caught: unknown) {
        cause = caught;
      }
      finish({ ok: false, cause }, false);
    });
  });
};

export const decodeUnityLzmaBlock = async (
  input: Buffer,
  expected: number,
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> => {
  if (
    !Number.isSafeInteger(expected) ||
    expected < 0 ||
    expected > maximumBytes
  )
    throw new BinaryResourceFailure(
      "structure",
      maximumBytes,
      "LZMA decoded length exceeds the object budget",
    );
  assertArtifactReadActive(signal);
  const alone = lzma1AloneFromRaw(input, BigInt(expected));
  const header = readLzma1AloneHeader(alone);
  if (!header.ok) return rejectLzma(`Unity LZMA block: ${header.message}`);
  const leadIn = checkLzma1RangeCoderLeadIn(alone);
  if (leadIn !== undefined)
    return rejectLzma(`Unity LZMA block: ${leadIn.message}`);
  return await decodeAloneInWorker(
    alone,
    header.dictionaryBytes,
    expected,
    signal,
  );
};
