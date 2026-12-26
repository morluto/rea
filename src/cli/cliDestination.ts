import { Writable } from "node:stream";

import { errorMessage } from "../kernel/errorMessage.js";
import type { CliServeOptions } from "./types.js";

const isError = (cause: unknown): cause is Error => {
  try {
    return cause instanceof Error;
  } catch {
    return false;
  }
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
        done(
          isError(cause) ? cause : new Error(errorMessage(cause), { cause }),
        );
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
