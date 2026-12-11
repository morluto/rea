import { Writable } from "node:stream";

import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";

export const captureOutput = (terminal = false) => {
  const chunks: Buffer[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  if (terminal) Object.defineProperty(destination, "isTTY", { value: true });
  return {
    destination,
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
};

export const captureResultOutput = (
  argv: readonly string[],
  terminal = false,
) => {
  const captured = captureOutput(terminal);
  const output = createCliResultOutput(
    parseCliOutputArguments(argv),
    captured.destination,
  );
  return { ...captured, output };
};

export const failingDestination = (cause: Error): Writable =>
  new Writable({
    write(_chunk, _encoding, callback) {
      callback(cause);
    },
  });
