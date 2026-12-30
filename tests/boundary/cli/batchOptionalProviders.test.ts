import { expect, it, onTestFinished, vi } from "vitest";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import * as providers from "../../../src/composition/optionalObservationProviders.js";
import {
  batchCallsSchema,
  type BatchRecord,
} from "../../../src/cli/batchCalls.js";
import { withBatchResources } from "../../../src/cli/batchResources.js";
import { runBatchSession } from "../../../src/cli/batchSession.js";
import { closeCliResources } from "../../../src/cli/cliResources.js";
import { silentLogger } from "../../../src/logger.js";
import { optionalObservationFactories } from "../../fixtures/optionalObservationProviders.js";

const batch = (signal: AbortSignal, calls: unknown, emitted: BatchRecord[]) =>
  withBatchResources(signal, (own) =>
    runBatchSession({
      calls: batchCallsSchema.parse(calls),
      options: { jsonl: true, continue: false, stopOnError: false },
      environment: {},
      logger: silentLogger,
      signal,
      own,
      emit: async (record) => {
        emitted.push(record);
      },
    }),
  );

it("gives an optional provider the settings updated by the preceding batch call", async () => {
  const fixtures = optionalObservationFactories([]);
  const runtime = await fixtures.javascriptRuntimeObservation();
  const observed: (number | undefined)[] = [];
  const create = vi
    .spyOn(providers, "createOptionalObservationFactories")
    .mockImplementation((_environment, read) => ({
      ...fixtures,
      javascriptRuntimeObservation: async () => ({
        ...runtime,
        listTargets: async (...args) => {
          observed.push(read?.().overrides["asar.max_header_bytes"]);
          return runtime.listTargets(...args);
        },
      }),
    }));
  onTestFinished(() => {
    create.mockRestore();
  });
  const emitted: BatchRecord[] = [];
  const result = await batch(
    new AbortController().signal,
    [
      {
        id: 1,
        tool: "update_analysis_settings",
        arguments: {
          changes: [
            {
              setting: "asar.max_header_bytes",
              action: "set",
              value: 33554432,
            },
          ],
        },
      },
      {
        id: 2,
        tool: "list_javascript_runtime_targets",
        arguments: { inspector_endpoint: "http://127.0.0.1:9222" },
      },
    ],
    emitted,
  );
  expect(result).toMatchObject({ ok: true, value: { failed: false } });
  expect(emitted.map((record) => record.status)).toEqual(["ok", "ok"]);
  expect(observed).toEqual([33554432]);
});

it("owns all optional providers when startup is cancelled and retries only failed cleanup", async () => {
  const fixtures = optionalObservationFactories([]);
  const controller = new AbortController();
  const closed: string[] = [];
  let failActive = true;
  const closing = (name: string) => async () => {
    closed.push(name);
    if (name === "active" && failActive) {
      failActive = false;
      throw new ProviderCleanupError("electron", ["active.tmp"], {});
    }
  };
  const load = vi
    .spyOn(providers, "loadOptionalObservationProviders")
    .mockImplementation(async () => {
      const loaded = {
        browserObservation: Object.assign(await fixtures.browserObservation(), {
          close: closing("browser"),
        }),
        browserScenarioCapture: Object.assign(
          await fixtures.browserScenarioCapture(),
          { close: closing("scenario") },
        ),
        electronObservation: Object.assign(
          await fixtures.electronObservation(),
          { close: closing("electron") },
        ),
        electronActiveObservation: Object.assign(
          await fixtures.electronActiveObservation(),
          { close: closing("active") },
        ),
        javascriptRuntimeObservation: Object.assign(
          await fixtures.javascriptRuntimeObservation(),
          { close: closing("runtime") },
        ),
      };
      controller.abort();
      return loaded;
    });
  onTestFinished(() => {
    load.mockRestore();
  });
  const emitted: BatchRecord[] = [];
  try {
    const result = await batch(controller.signal, [], emitted);
    expect(result).toMatchObject({
      ok: false,
      error: { cleanupIncomplete: true },
    });
    if (!result.ok)
      expect(result.error.cleanupResources).toEqual(["active.tmp"]);
    expect(emitted).toEqual([]);
    expect(closed.toSorted()).toEqual([
      "active",
      "browser",
      "electron",
      "runtime",
      "scenario",
    ]);
  } finally {
    await closeCliResources();
  }
  await closeCliResources();
  expect(closed.toSorted()).toEqual([
    "active",
    "active",
    "browser",
    "electron",
    "runtime",
    "scenario",
  ]);
});
