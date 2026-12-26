import { EventEmitter } from "node:events";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { readFileHandleChunks } from "../../filesystem/readFileHandleChunks.js";
import {
  ProcessCaptureReadFailure,
  withProcessCaptureFile,
} from "./ProcessCaptureRead.js";

const cancelledRead = async (
  stage: "same" | "distinct" | "stream" | "completed",
) => {
  const root = await createTestTempDirectory("rea-capture-read-");
  const path = join(root, "input");
  const writeOnly = stage === "same" || stage === "distinct";
  if (!writeOnly) await writeFile(path, "inert bytes");
  const file = await open(path, writeOnly ? "w" : "r");
  const controller = new AbortController();
  const reason = { caller: "stop descriptor observation" };
  let physical: unknown;
  try {
    if (!(file instanceof EventEmitter))
      throw new Error("Expected file close events");
    if (stage !== "stream")
      file.once("close", () =>
        controller.abort(stage === "same" ? physical : reason),
      );
    const failure: unknown = await withProcessCaptureFile(
      path,
      file,
      controller.signal,
      undefined,
      async (owned) => {
        if (stage === "stream") controller.abort(reason);
        const chunks: Buffer[] = [];
        try {
          for await (const chunk of readFileHandleChunks(owned, {
            signal: controller.signal,
          }))
            chunks.push(chunk);
        } catch (cause) {
          physical = cause;
          throw cause;
        }
        return Buffer.concat(chunks).toString("utf8");
      },
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof ProcessCaptureReadFailure))
      throw new Error("Expected a typed capture read failure", {
        cause: failure,
      });
    expect(failure.cancellation?.reason).toBe(
      stage === "same" ? physical : reason,
    );
    expect(failure.cleanupIncomplete).toBe(false);
    expect(file.fd).toBe(-1);
    return { failure, physical, reason };
  } finally {
    await file.close();
  }
};

it.each(["same", "distinct"] as const)(
  "keeps an actual native read failure primary after %s cancellation during close",
  async (stage) => {
    const { failure, physical } = await cancelledRead(stage);
    expect(physical).toMatchObject({ code: "EBADF" });
    expect(failure.reason).toBe("capture_failed");
    expect(failure.userCategory).toBeUndefined();
    expect(failure.cause).toBe(physical);
    expect(failure.outcome).toEqual({ kind: "failed", cause: physical });
  },
);

it.each(["stream", "completed"] as const)(
  "retains actual %s cancellation recorded by the file owner",
  async (stage) => {
    const { failure, reason } = await cancelledRead(stage);
    expect(failure.reason).toBe("cancelled");
    expect(failure.cause).toBe(reason);
    if (stage === "stream") expect(failure.outcome.kind).toBe("failed");
    else
      expect(failure.outcome).toEqual({
        kind: "completed",
        value: "inert bytes",
      });
  },
);
