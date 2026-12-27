import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { dumpDconfDatabase } from "../../desktop/DconfDatabaseReader.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  desktopApplicationStateSchema,
  type DconfViewFailure,
} from "../../domain/desktop/desktopState.js";
import type { Evidence } from "../../domain/evidence.js";
import { inspectDesktopApplicationState } from "./DesktopApplicationState.js";
import {
  HOME,
  capture,
  checkpoint,
  readers,
  retained,
  writeCaptureFolder,
} from "./desktopCapture.fixture.js";

const dconfCapture = async () => {
  const base = capture();
  const path = `${HOME}/.config/dconf/user`;
  const bytes = Buffer.from("GVariant\0\0\0\0");
  return writeCaptureFolder(
    {
      ...base,
      state: {
        ...base.state,
        content_roots: [path],
        checkpoints: [
          checkpoint("baseline", "baseline", [], [retained(path, bytes)]),
        ],
      },
    },
    undefined,
    [bytes],
  );
};

const expectReadRefusal = (
  evidence: Evidence | AnalysisError,
  failure: DconfViewFailure,
  error: string | ReturnType<typeof expect.stringMatching>,
) => {
  if (!("normalized_result" in evidence)) throw evidence;
  const state = desktopApplicationStateSchema.parse(evidence.normalized_result);
  expect(state.paths).toMatchObject([
    {
      home_path: ".config/dconf/user",
      versions: [
        {
          format: "dconf",
          view: null,
          view_error: error,
          view_failure: failure,
        },
      ],
    },
  ]);
};

it.each([
  {
    kind: "descriptor-unavailable",
    code: "ENOENT",
    exitCode: null,
    command: null,
    stderr: null,
    error: "descriptor path unavailable",
  },
  {
    kind: "exited",
    code: null,
    exitCode: 17,
    command: "/tools/dconf",
    stderr: "bad profile",
    error: "dconf dump failed",
  },
] as const)("retains $kind diagnostics without an empty view", async (dump) => {
  const evidence = await inspectDesktopApplicationState(await dconfCapture(), {
    ...readers,
    dconf: async () => ({ ok: false, ...dump }),
  });
  const { error, exitCode, ...details } = dump;
  expectReadRefusal(evidence, { ...details, exit_code: exitCode }, error);
});

it.skipIf(process.platform !== "linux")(
  "retains a real dconf command failure in state Evidence",
  async () => {
    const tools = await createTestTempDirectory("dconf-state-diagnostics-");
    const command = join(tools, "dconf");
    await writeFile(command, "#!/bin/sh\nexit 17\n", { mode: 0o600 });
    const folder = await dconfCapture();
    const evidence = await inspectDesktopApplicationState(folder, {
      ...readers,
      dconf: (database, signal) =>
        dumpDconfDatabase(database, { REA_DCONF_COMMAND: command }, signal),
    });
    expectReadRefusal(
      evidence,
      {
        kind: "launch-failed",
        code: "EACCES",
        exit_code: null,
        command,
        stderr: null,
      },
      expect.stringMatching(/\S/u),
    );
  },
);
