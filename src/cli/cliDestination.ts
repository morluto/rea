import { Writable } from "node:stream";

import { errorMessage } from "../kernel/errorMessage.js";
import type { CliServeOptions } from "./types.js";

const captureError = (cause: unknown): Error => {
  try {
    if (cause instanceof Error) return cause;
  } catch {
    // A thrown value can have an unreadable prototype.
  }
  return new Error(errorMessage(cause), { cause });
};

export const cliResultDestination = (
  stdout: CliServeOptions["stdout"],
): Writable => {
  if (stdout === undefined) return process.stdout;
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try {
        stdout(chunk.toString("utf8"));
      } catch (cause) {
        done(captureError(cause));
        return;
      }
      done();
    },
  });
  Object.defineProperty(destination, "isTTY", {
    value: process.stdout.isTTY === true,
  });
  return destination;
};
