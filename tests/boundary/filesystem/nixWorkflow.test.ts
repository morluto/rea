import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

it("runs the Nix installed check for changes to the managed update guard", async () => {
  const source = await readFile(
    new URL("../../../.github/workflows/nix.yml", import.meta.url),
    "utf8",
  );
  const workflow = z
    .object({
      on: z.object({ pull_request: z.object({ paths: z.array(z.string()) }) }),
    })
    .parse(parse(source));
  const paths = workflow.on.pull_request.paths;
  const changed = [
    "nix/installed.nix",
    "src/application/Update.ts",
    "src/application/UpdateRuntime.ts",
    "src/application/UpdateRuntime.release.test.ts",
    "src/cli/updateNotice.ts",
  ];
  expect(
    changed.filter((path) =>
      paths.some((pattern) => posix.matchesGlob(path, pattern)),
    ),
  ).toEqual([
    "nix/installed.nix",
    "src/application/Update.ts",
    "src/application/UpdateRuntime.ts",
  ]);
});
