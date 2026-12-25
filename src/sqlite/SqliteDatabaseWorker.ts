import { open, readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { inspectSqliteDatabaseInputSchema } from "../domain/sqlite/sqliteDatabase.js";
import {
  foreignHeaderPrefix,
  SQLITE_DATABASE_HEADER_BYTES,
  SQLITE_HEADER,
} from "../domain/sqliteFormat.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { withOwnedFileHandle } from "../filesystem/OwnedRegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { inspectSqliteDatabaseSnapshot } from "./SqliteDatabaseInspection.js";
import {
  SQLITE_CORRUPT,
  SQLITE_DATABASE_LIMITS,
  SQLITE_NOMEM,
  SQLITE_NOTADB,
  SQLITE_TOOBIG,
  SqliteColumnEvaluationFailure,
  SqliteColumnLimitFailure,
  SqliteInspectionFailure,
  SqliteNotADatabaseFailure,
  sqlitePrimaryResultCode,
} from "./SqliteDatabaseLimits.js";
import { errorMessage } from "../kernel/errorMessage.js";

type RejectedHeader =
  | { readonly reason: "unrecognized" | "malformed" }
  | { readonly reason: "truncated"; readonly availableBytes: number };

const classifyRejectedHeader = async (
  path: string,
  foreignReason: "unrecognized" | "malformed",
): Promise<RejectedHeader> => {
  const owner = new OwnedFileHandle(await open(path, "r"));
  return withOwnedFileHandle(path, owner, {}, async (handle) => {
    const prefix = await readFileHandleRange(handle, 0, SQLITE_HEADER.length);
    if (foreignHeaderPrefix(prefix)) return { reason: foreignReason };
    const { size } = await handle.stat();
    return size < SQLITE_DATABASE_HEADER_BYTES
      ? { reason: "truncated", availableBytes: size }
      : { reason: "malformed" };
  });
};

const requestSchema = z.strictObject({
  snapshot_path: z.string(),
  reply_path: z.string(),
  input: inspectSqliteDatabaseInputSchema,
});
const main = async (): Promise<void> => {
  const requestPath = process.argv[2];
  if (requestPath === undefined)
    throw new Error("Owned SQLite worker request path missing.");
  const request = requestSchema.parse(
    JSON.parse(await readFile(requestPath, "utf8")),
  );
  let reply: unknown;
  try {
    reply = {
      ok: true,
      inspection: inspectSqliteDatabaseSnapshot(
        request.snapshot_path,
        request.input,
      ),
    };
  } catch (cause: unknown) {
    const code = sqlitePrimaryResultCode(cause);
    const message = errorMessage(cause);
    const notADatabase =
      code === SQLITE_NOTADB || cause instanceof SqliteNotADatabaseFailure;
    const rejectedHeader =
      notADatabase || code === SQLITE_CORRUPT
        ? await classifyRejectedHeader(
            request.snapshot_path,
            notADatabase ? "unrecognized" : "malformed",
          )
        : undefined;
    reply =
      cause instanceof SqliteColumnEvaluationFailure
        ? {
            ok: false,
            reason: cause.reason,
            message,
            readable_columns: cause.readableColumns,
          }
        : rejectedHeader?.reason === "truncated"
          ? {
              ok: false,
              reason: "truncated",
              message: `SQLite database header is truncated: the file has fewer than ${String(SQLITE_DATABASE_HEADER_BYTES)} bytes`,
              available_bytes: rejectedHeader.availableBytes,
              required_bytes: SQLITE_DATABASE_HEADER_BYTES,
            }
          : cause instanceof SqliteColumnLimitFailure
            ? {
                ok: false,
                reason: cause.reason,
                message,
                selected_columns: cause.selectedColumns,
                engine_column_limit: cause.engineColumnLimit,
              }
            : {
                ok: false,
                reason:
                  rejectedHeader?.reason ??
                  (cause instanceof SqliteInspectionFailure
                    ? cause.reason
                    : code === SQLITE_NOMEM
                      ? "sqlite-nomem"
                      : code === SQLITE_TOOBIG
                        ? "output-limit"
                        : "malformed"),
                message,
              };
  }
  let encoded = JSON.stringify(reply);
  if (Buffer.byteLength(encoded) > SQLITE_DATABASE_LIMITS.outputBytes)
    encoded = JSON.stringify({
      ok: false,
      reason: "output-limit",
      message:
        "Complete SQLite evidence exceeds the 16 MiB JSON reply budget; no partial success was returned.",
    });
  await writeFile(request.reply_path, encoded, { flag: "wx", mode: 0o600 });
};
await main();
