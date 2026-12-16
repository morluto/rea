import { expect, it } from "vitest";
import { nodeShebang } from "./nodeShebang.js";

it.each([
  ["-S 'node --no-warnings'", true],
  ["--split-string 'node --no-warnings'", true],
  ["-S '-u NODE_OPTIONS' node", true],
  ["-S 'deno run' node", false],
  ["--split-string= 'node --version'", false],
  ["-S 'MODE=production' node", true],
] as const)("resolves nested env split operands in %s", (args, expected) => {
  expect(nodeShebang(Buffer.from(`#!/usr/bin/env -S ${args}\n`))).toBe(
    expected,
  );
});
