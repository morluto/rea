import { expect, it } from "vitest";

import { createCliCompletions } from "../../../src/cli/completions.js";
import { createCliShell } from "../../../src/cli/cliShell.js";

const completionOutput = (words: readonly string[]): string => {
  let text = "";
  const cli = createCliShell({
    selectedEnvironment: { NO_UPDATE_NOTIFIER: "1" },
    registrations: [],
  });
  const completion = createCliCompletions(cli, {
    COMPLETE: "bash",
    _COMPLETE_INDEX: String(words.length - 1),
  });
  expect(
    completion.complete(["--", ...words], {
      stdout: (value) => {
        text += value;
      },
    }),
  ).toBe(true);
  return text;
};

it("does not offer output flags as the value of --format", () => {
  expect(completionOutput(["rea", "mcp", "doctor", "--format", "--j"])).toBe(
    "",
  );
  expect(completionOutput(["rea", "mcp", "doctor", "--format", "-"])).toBe("");
});

it("still completes the values of --format", () => {
  expect(completionOutput(["rea", "mcp", "doctor", "--format", ""])).toBe(
    "toon\vjson\vyaml\vmd\vjsonl",
  );
  expect(completionOutput(["rea", "mcp", "doctor", "--format", "j"])).toBe(
    "json\vjsonl",
  );
});
