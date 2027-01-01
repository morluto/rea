import { isAborted } from "../../domain/analysisErrorCore.js";
import type { ReadableStreamReadResult } from "node:stream/web";
import { ResponseBodyCleanup } from "../../providers/ResponseBodyCleanup.js";
import { fileURLToPath } from "node:url";

import { mediaTypeEssence } from "../../domain/analysisView/recordedMediaType.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceRetryFailure,
  type ArtifactResourceScope,
} from "../../resources/index.js";
import { STATE_INTAKE_LIMIT_BYTES } from "../../application/environment/environmentStateDocument.js";
import { isExactJsonNumber } from "../../domain/exactJsonNumber.js";
import { paddedBase64ByteLength } from "../../domain/paddedBase64.js";
import { err, ok, type Result } from "../../domain/result.js";
import { safeParseJson } from "../../domain/safeJson.js";
import {
  RegularFileCapacityError,
  readStableFileBytes,
} from "../../filesystem/readStableFileBytes.js";
import {
  RegularFileCleanupFailure,
  regularFileCancellation,
  withOwnedRegularFile,
} from "../../filesystem/OwnedRegularFile.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import {
  AbortedWait,
  waitForAbortable,
} from "../../process/AbortablePromise.js";
import { isRecord } from "../../kernel/isRecord.js";

export type IntakeFailure =
  | "not-found"
  | "permission"
  | "not-regular-file"
  | "changed"
  | "read-failed"
  | "timeout"
  | "http-status"
  | "network"
  | "cancelled";

export interface RpcError {
  readonly code: number;
  readonly message: string;
  readonly data?:
    | { readonly path: string }
    | { readonly reason: IntakeFailure }
    | { readonly max_response_bytes: number; readonly reply_bytes: number };
}

const INVALID_PARAMS = -32602;
export const SERVER_ERROR = -32000;

export const CANCELLED: RpcError = {
  code: SERVER_ERROR,
  message: "the call was cancelled and left the state unchanged",
  data: { reason: "cancelled" },
};

const STATE_FETCH_TIMEOUT_MS = 30_000;

export type StateFetcher = (url: URL, signal: AbortSignal) => Promise<Response>;

const fetchStateDocument: StateFetcher = (url, signal) =>
  fetch(url, { signal, redirect: "error" });

export interface StateIntake {
  readonly fetchState: StateFetcher;
  readonly timeoutMs: number;
}

export const DEFAULT_STATE_INTAKE: StateIntake = {
  fetchState: fetchStateDocument,
  timeoutMs: STATE_FETCH_TIMEOUT_MS,
};

const NOT_EXACT_JSON = Symbol("not exact JSON");

export const exactJsonReviver = (
  _key: string,
  value: unknown,
  context?: { readonly source?: string },
): unknown =>
  typeof value === "number" && !isExactJsonNumber(value, context?.source)
    ? NOT_EXACT_JSON
    : value;

export const invalidParams = (detail: string, path?: string): RpcError => ({
  code: INVALID_PARAMS,
  message: `invalid params: ${detail}`,
  ...(path === undefined ? {} : { data: { path } }),
});

const TOO_LARGE = invalidParams(
  `the state document exceeds ${String(STATE_INTAKE_LIMIT_BYTES)} bytes`,
);

const unreadable = (reason: IntakeFailure): RpcError => ({
  ...invalidParams("the file uri does not name a readable regular file"),
  data: { reason },
});

const fetchFailed = (reason: IntakeFailure): RpcError => ({
  code: SERVER_ERROR,
  message: "the state document could not be downloaded",
  data: { reason },
});

const FILE_FAILURES: ReadonlyMap<string, IntakeFailure> = new Map([
  ["ENOENT", "not-found"],
  ["ENOTDIR", "not-found"],
  ["EACCES", "permission"],
  ["EPERM", "permission"],
  ["EISDIR", "not-regular-file"],
  ["ENOTFILE", "not-regular-file"],
  ["ESTALE", "changed"],
]);

const fileFailure = (cause: unknown): IntakeFailure =>
  (cause instanceof Error && "code" in cause
    ? FILE_FAILURES.get(String(cause.code))
    : undefined) ?? "read-failed";

const MAX_INLINE_BASE64_CHARACTERS =
  Math.ceil(STATE_INTAKE_LIMIT_BYTES / 3) * 4;

const parseDocumentBytes = (bytes: Uint8Array): Result<unknown, RpcError> => {
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "strip-signature");
  } catch {
    return err(invalidParams("the file is not UTF-8 text"));
  }
  const parsed = safeParseJson(text, exactJsonReviver);
  return parsed.ok
    ? ok(parsed.value)
    : err(invalidParams("the file is not JSON"));
};

const CLOSE_FAILED: RpcError = {
  code: SERVER_ERROR,
  message:
    "the state file could not be closed; the server retries the close before the next file read and at shutdown",
};

const STILL_OPEN: RpcError = {
  code: SERVER_ERROR,
  message:
    "an earlier state file is still open after its close failed, so no file was read",
};

const readStateFile = async (
  path: string,
  cancel: AbortSignal,
  files: ArtifactResourceScope,
): Promise<Result<Buffer, RpcError>> => {
  try {
    const read = () =>
      withOwnedRegularFile(
        path,
        {
          symlinks: "follow",
          signal: cancel,
          retainFailedClose: (owner) =>
            files.retain({
              kind: "file-handle",
              resource: path,
              handle: owner,
            }),
        },
        ({ handle }) =>
          readStableFileBytes(handle, path, STATE_INTAKE_LIMIT_BYTES, {
            symlinks: "follow",
            signal: cancel,
          }),
      );
    return ok(await files.run(read, cancel));
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) return err(CLOSE_FAILED);
    if (cause instanceof ArtifactResourceRetryFailure) return err(STILL_OPEN);
    if (
      regularFileCancellation(cause) !== undefined ||
      (cause instanceof ArtifactReaderFailure && cause.reason === "cancelled")
    )
      return err(CANCELLED);
    return err(
      cause instanceof RegularFileCapacityError
        ? TOO_LARGE
        : unreadable(fileFailure(cause)),
    );
  }
};

interface DownloadBounds {
  readonly signal: AbortSignal;
  readonly failure: () => IntakeFailure;
}

const downloadBounds = (
  timeoutMs: number,
  cancel: AbortSignal,
): DownloadBounds => {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: AbortSignal.any([timeout, cancel]),
    failure: () =>
      isAborted(cancel)
        ? "cancelled"
        : isAborted(timeout)
          ? "timeout"
          : "network",
  };
};

const cancelReader = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> => {
  try {
    await reader.cancel();
  } catch (cause: unknown) {
    const alreadyErrored = await reader.closed.then(
      () => false,
      () => true,
    );
    if (!alreadyErrored) throw cause;
  } finally {
    reader.releaseLock();
  }
};

const discardBody = (
  body: ReadableStream<Uint8Array> | null,
  responses: ResponseBodyCleanup,
): void => {
  if (body !== null) responses.cancel(() => cancelReader(body.getReader()));
};

const readCapped = async (
  body: ReadableStream<Uint8Array> | null,
  bounds: DownloadBounds,
  responses: ResponseBodyCleanup,
): Promise<Result<Buffer, RpcError>> => {
  if (body === null) return ok(Buffer.alloc(0));
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let mustCancel = true;
  try {
    for (;;) {
      if (isAborted(bounds.signal)) return err(fetchFailed(bounds.failure()));
      let result: ReadableStreamReadResult<Uint8Array> | AbortedWait;
      try {
        result = await waitForAbortable(reader.read(), bounds.signal);
      } catch (cause: unknown) {
        mustCancel = false;
        throw cause;
      }
      if (result instanceof AbortedWait)
        return err(fetchFailed(bounds.failure()));
      if (result.done) {
        mustCancel = false;
        return ok(Buffer.concat(chunks, total));
      }
      total += result.value.byteLength;
      if (total > STATE_INTAKE_LIMIT_BYTES) return err(TOO_LARGE);
      chunks.push(result.value);
    }
  } catch {
    return err(fetchFailed(bounds.failure()));
  } finally {
    if (mustCancel) responses.cancel(() => cancelReader(reader));
    else reader.releaseLock();
  }
};

const downloadState = async (
  url: URL,
  intake: StateIntake,
  cancel: AbortSignal,
  responses: ResponseBodyCleanup,
): Promise<Result<Buffer, RpcError>> => {
  const bounds = downloadBounds(intake.timeoutMs, cancel);
  const fetching = Promise.resolve().then(() =>
    intake.fetchState(url, bounds.signal),
  );
  let response: Response | AbortedWait;
  try {
    response = await waitForAbortable(fetching, bounds.signal);
  } catch {
    return err(fetchFailed(bounds.failure()));
  }
  if (response instanceof AbortedWait) {
    void fetching
      .then(
        (late) => discardBody(late.body, responses),
        () => undefined,
      )
      .catch(() => undefined);
    return err(fetchFailed(bounds.failure()));
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (!response.ok || declared > STATE_INTAKE_LIMIT_BYTES) {
    discardBody(response.body, responses);
    return err(
      response.ok
        ? TOO_LARGE
        : {
            ...fetchFailed("http-status"),
            message: `the state document download answered HTTP ${String(response.status)}`,
          },
    );
  }
  return readCapped(response.body, bounds, responses);
};

const NETWORK_SHARE = invalidParams(
  "a file:// uri names a path on this host, not a network share",
);

const UNC_PATH = /^[\\/]{2}/u;

const localFilePath = (url: URL): Result<string, RpcError> => {
  if (url.host !== "" && url.host !== "localhost") return err(NETWORK_SHARE);
  if (UNC_PATH.test(url.pathname)) return err(NETWORK_SHARE);
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch {
    return err(invalidParams("a file:// uri names a local absolute path"));
  }
  return UNC_PATH.test(path) ? err(NETWORK_SHARE) : ok(path);
};

const fileBytes = async (
  file: Readonly<Record<string, unknown>>,
  intake: StateIntake,
  cancel: AbortSignal,
  files: ArtifactResourceScope,
  responses: ResponseBodyCleanup,
): Promise<Result<Uint8Array, RpcError>> => {
  if (typeof file.bytes === "string" && file.uri === undefined) {
    if (file.bytes.length > MAX_INLINE_BASE64_CHARACTERS) return err(TOO_LARGE);
    const byteLength = paddedBase64ByteLength(file.bytes);
    if (byteLength === undefined)
      return err(invalidParams("the file part's bytes are not base64"));
    if (byteLength > STATE_INTAKE_LIMIT_BYTES) return err(TOO_LARGE);
    return ok(Buffer.from(file.bytes, "base64"));
  }
  if (
    typeof file.uri !== "string" ||
    file.bytes !== undefined ||
    !URL.canParse(file.uri)
  )
    return err(
      invalidParams("a file part carries exactly one of bytes or a uri"),
    );
  const url = new URL(file.uri);
  if (url.protocol === "https:")
    return downloadState(url, intake, cancel, responses);
  if (url.protocol !== "file:")
    return err(invalidParams("a file uri is a file:// or https:// URL"));
  const path = localFilePath(url);
  return path.ok ? readStateFile(path.value, cancel, files) : path;
};

export const partDocument = async (
  part: unknown,
  intake: StateIntake,
  cancel: AbortSignal,
  files: ArtifactResourceScope,
  responses: ResponseBodyCleanup,
): Promise<Result<unknown, RpcError>> => {
  if (isRecord(part) && part.kind === "data" && isRecord(part.data))
    return ok(part.data);
  if (!isRecord(part) || part.kind !== "file" || !isRecord(part.file))
    return err(
      invalidParams(
        "a data/add part is a data part holding the document or a file part carrying it",
      ),
    );
  const { mimeType } = part.file;
  if (
    mimeType !== undefined &&
    (typeof mimeType !== "string" ||
      mediaTypeEssence(mimeType) !== "application/json")
  )
    return err(invalidParams("a file part's mimeType is application/json"));
  const bytes = await fileBytes(part.file, intake, cancel, files, responses);
  return bytes.ok ? parseDocumentBytes(bytes.value) : bytes;
};
