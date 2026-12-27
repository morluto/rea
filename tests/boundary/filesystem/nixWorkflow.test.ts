import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

it.each([
  {
    input: "the managed update guard",
    selected: [
      "nix/installed.nix",
      "src/application/Update.ts",
      "src/application/UpdateRuntime.ts",
    ],
    unrelated: [
      "src/application/UpdateRuntime.release.test.ts",
      "src/cli/updateNotice.ts",
    ],
  },
  {
    input: "the packaged CLI launcher",
    selected: [
      "scripts/rea.mjs",
      "scripts/lib/cli-compiled-runtime.mjs",
      "scripts/lib/cli-process-environment.mjs",
      "scripts/lib/runtime-admission.mjs",
    ],
    unrelated: ["scripts/lib/verifier-fixture.mjs"],
  },
])(
  "runs the Nix installed check for changes to $input",
  async ({ selected, unrelated }) => {
    const source = await readFile(
      new URL("../../../.github/workflows/nix.yml", import.meta.url),
      "utf8",
    );
    const workflow = z
      .object({
        on: z.object({
          pull_request: z.object({ paths: z.array(z.string()) }),
        }),
      })
      .parse(parse(source));
    const paths = workflow.on.pull_request.paths;
    expect(
      [...selected, ...unrelated].filter((path) =>
        paths.some((pattern) => posix.matchesGlob(path, pattern)),
      ),
    ).toEqual(selected);
  },
);
