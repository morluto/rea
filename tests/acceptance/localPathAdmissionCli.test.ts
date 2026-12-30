import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { parseEvidence } from "../../src/domain/evidence.js";
import { pythonPycFixture } from "../../src/python/PythonPyc.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "rejects empty paths before they can become the working directory",
  async ({ cli }) => {
    const cwd = await createTestTempDirectory("rea-empty-local-path-");
    const selections: readonly (readonly [readonly string[], string])[] = [
      [["inspect-python-pyc", ""], "path"],
      [["inspect-web-network-capture", "", "har"], "capturePath"],
      [["inspect-native-data-type", ""], "path"],
      [["decompile-all", "", "--output", "out"], "path"],
      [["observe-native-calls", "", "{}"], "path"],
      [
        ["inspect-il2cpp-metadata", "unread", "--ghidra-seeds", ""],
        "ghidraSeeds",
      ],
      [["capture-process", ""], "scenario"],
      [["compare-process-captures", "", "unread"], "left"],
      [["compare-process-captures", "unread", ""], "right"],
      [["compare-process-captures", "unread", "unread", ""], "traceSpec"],
      [["export-desktop-application", "", "unread"], "capture"],
      [["export-desktop-application", "unread", ""], "directory"],
      [
        ["export-desktop-application", "unread", "output", "--task", ""],
        "task.0",
      ],
      [["describe-desktop-application-task", ""], "capture"],
      [["inspect-desktop-application-state", ""], "capture"],
      [
        [
          "capture-desktop-application",
          "--executable",
          "notes",
          "--output",
          "unread",
          "--package-file",
          "",
        ],
        "packageFile",
      ],
      [["environment-export", "unread", ""], "directory"],
      [
        ["environment-export", "unread", "output", "--package-tarball", ""],
        "packageTarball",
      ],
    ];
    for (const [selected, field] of selections) {
      const result = await cli.run({ arguments: [...selected, "--json"], cwd });
      const label = `${selected[0]!} ${field}`;
      expect(result.exitCode, label).toBe(1);
      expect(result.json, label).toMatchObject({
        code: "VALIDATION_ERROR",
        fieldErrors: expect.arrayContaining([
          expect.objectContaining({
            path: field,
            code: "too_small",
            missing: false,
          }),
        ]),
      });
    }
  },
);

cliTest(
  "still inspects an explicit relative file with its exact digest",
  async ({ cli }) => {
    const cwd = await createTestTempDirectory("rea-relative-local-path-");
    const bytes = pythonPycFixture();
    const path = join(cwd, "selected.pyc");
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-python-pyc", "./selected.pyc", "--json"],
      cwd,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(parseEvidence(result.json)).toMatchObject({
      operation: "inspect_python_pyc",
      subject: {
        local_path: path,
        identity: { sha256: createHash("sha256").update(bytes).digest("hex") },
      },
    });
  },
);
