import { StringDecoder } from "node:string_decoder";
import { Writable } from "node:stream";

import type { CliServeOptions } from "./types.js";

/**
 * Where one invocation writes its result document. A callback owns captured
 * output and keeps the process terminal's presentation; otherwise the process
 * owns stdout directly.
 */
export const cliResultDestination = (
  stdout: CliServeOptions["stdout"],
): Writable => {
  if (stdout === undefined) return process.stdout;
  const decoder = new StringDecoder("utf8");
  const emit = (text: string, done: (error?: Error | null) => void): void => {
    try {
      if (text.length > 0) stdout(text);
    } catch (cause) {
      done(cause instanceof Error ? cause : new Error(String(cause)));
      return;
    }
    done();
  };
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      emit(decoder.write(chunk), done);
    },
    final(done) {
      emit(decoder.end(), done);
    },
  });
  Object.defineProperty(destination, "isTTY", {
    value: process.stdout.isTTY === true,
  });
  return destination;
};
