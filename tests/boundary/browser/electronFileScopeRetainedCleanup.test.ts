import { setImmediate as nextTurn } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect, it, onTestFinished, vi } from "vitest";

import { asarHeaderBytes } from "../../fixtures/asarHeader.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import {
  authorizedElectronFile,
  ElectronFileScope,
} from "../../../src/browser/ElectronFileScope.js";

const state = vi.hoisted(() => ({
  archive: undefined as string | undefined,
  closeAttempts: 0,
  gate: undefined as
    | {
        hold(): Promise<void>;
        reached(operation: Promise<unknown>, boundary: string): Promise<void>;
      }
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (String(args[0]) !== state.archive) return handle;
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "close")
            return async () => {
              state.closeAttempts += 1;
              if (state.closeAttempts === 1)
                throw new Error("injected ASAR descriptor close failure");
              if (state.closeAttempts === 2) await state.gate?.hold();
              await target.close();
            };
          return Reflect.get(target, property, receiver) as unknown;
        },
      });
    },
  };
});

it("cancels Electron file authorization while retained ASAR cleanup retries", async () => {
  const root = await createTestTempDirectory("rea-electron-file-retained-");
  const archive = join(root, "app.asar");
  await writeFile(
    archive,
    Buffer.concat([
      asarHeaderBytes('{"files":{"index.html":{"size":1,"offset":"0"}}}'),
      Buffer.of(0),
    ]),
  );
  state.archive = archive;
  state.closeAttempts = 0;
  const gate = phaseGate();
  state.gate = gate;
  onTestFinished(async () => {
    state.archive = undefined;
    state.gate = undefined;
    gate.release();
  });
  const value = pathToFileURL(join(archive, "index.html")).href;
  const files = new ElectronFileScope();

  const failed = await authorizedElectronFile(
    value,
    undefined,
    "inspect_electron_page",
    undefined,
    files,
  ).catch((cause: unknown) => cause);
  expect(failed).toBeInstanceOf(ArtifactReaderFailure);
  expect(state.closeAttempts).toBe(1);

  const controller = new AbortController();
  const reason = new Error("cancelled while retained ASAR cleanup retries");
  const reading = authorizedElectronFile(
    value,
    controller.signal,
    "inspect_electron_page",
    undefined,
    files,
  );
  try {
    await gate.reached(reading, "retained ASAR cleanup");
    controller.abort(reason);
    const outcome = await Promise.race([
      reading.then(
        (value) => ({ kind: "resolved" as const, value }),
        (cause: unknown) => ({ kind: "rejected" as const, cause }),
      ),
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") throw new Error("Expected rejection");
    expect(outcome.cause).toBeInstanceOf(AnalysisCancelledError);
    expect(outcome.cause).toMatchObject({ cause: reason });
    expect(state.closeAttempts).toBe(2);
  } finally {
    controller.abort();
    gate.release();
    await reading.catch(() => {});
    await files.retryCleanup();
  }

  await expect(
    authorizedElectronFile(
      value,
      undefined,
      "inspect_electron_page",
      undefined,
      files,
    ),
  ).resolves.toBe(fileURLToPath(value));
});
