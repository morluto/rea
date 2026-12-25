import { Writable } from "node:stream";

import { errorMessage } from "../kernel/errorMessage.js";
import type { CliServeOptions } from "./types.js";

export const cliResultDestination = (
  stdout: CliServeOptions["stdout"],
): Writable => {
  if (stdout === undefined) return process.stdout;
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try {
        stdout(chunk.toString("utf8"));
        done();
      } catch (cause) {
        done(
          cause instanceof Error
            ? cause
            : new Error(errorMessage(cause), { cause }),
        );
      }
    },
  });
  Object.defineProperty(destination, "isTTY", {
    value: process.stdout.isTTY === true,
  });
  return destination;
};
