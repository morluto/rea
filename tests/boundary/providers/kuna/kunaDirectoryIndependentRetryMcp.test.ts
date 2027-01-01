import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it as test, onTestFinished } from "vitest";
import { AnalysisProviderRegistry } from "../../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../../src/application/binary/BinarySessionComposition.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { KunaProvider } from "../../../../src/kuna/KunaProvider.js";
import { createApplicationMcpHarness } from "../../../fixtures/applicationMcpHarness.js";
import { callAdvertisedMcpTool } from "../../../fixtures/advertisedMcpTool.js";
import { parseMcpToolError } from "../../../fixtures/mcpToolError.js";
import { createMcpSchemaValidation } from "../../../fixtures/mcpSchemaValidation.js";
import { awaitAcknowledgement } from "../../../fixtures/lifecycleAcknowledgement.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { fakeKunaCalls, writeFakeKuna } from "./fakeKuna.js";
import {
  FUNCTIONS,
  unprovenCleanupLauncher,
  writeKunaTarget,
} from "./kunaSessionFixture.js";
import { waitFor } from "../../../support/testWait.js";

const it = test.skipIf(process.platform === "win32");
const schemas = createMcpSchemaValidation();
afterAll(() => schemas.clear());

interface Attempt {
  readonly address?: string;
  readonly status?: string;
  readonly pseudocode_absence?: {
    readonly kind: string;
    readonly reason: string;
  };
  readonly limitations?: readonly string[];
}

const RETRY = {
  address_start: "0x1080",
  address_end: "0x1080",
  retry_failed: "independent_fresh",
};
const PROJECT_FAILURE = {
  status: "failed",
  pseudocode_absence: { kind: "provider-failure" },
};

const openKunaDirectory = async (
  options: {
    readonly decompile?: "hang";
    readonly timeoutMs?: string;
    readonly dependencies?: Omit<
      NonNullable<ConstructorParameters<typeof KunaProvider>[1]>,
      "platform"
    >;
  } = {},
) => {
  const root = await createTestTempDirectory("rea-directory-independent-");
  const kuna = await writeFakeKuna(root, {
    functions: FUNCTIONS,
    ...(options.decompile === undefined
      ? {}
      : { decompile: options.decompile }),
  });
  const output = join(root, "output");
  const target = await writeKunaTarget(root);
  const provider = new KunaProvider(
    {
      REA_KUNA_COMMAND: kuna,
      REA_KUNA_CACHE_DIR: join(root, "cache"),
      ...(options.timeoutMs === undefined
        ? {}
        : { REA_KUNA_TIMEOUT_MS: options.timeoutMs }),
    },
    { platform: process.platform, ...options.dependencies },
  );
  const { client, close } = await createApplicationMcpHarness({
    session: composeBinarySession(
      new AnalysisProviderRegistry([provider], "kuna"),
    ),
    schemaValidator: schemas,
    serverOptions: {
      environment: { ...process.env, REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact" },
    },
  });
  onTestFinished(async () => {
    await close();
    const closed = await provider.closeOwnedResources();
    if (!closed.ok) throw closed.error;
  });
  const call = (name: string, args: Record<string, unknown> = {}) =>
    callAdvertisedMcpTool(client, name, args, schemas.assertions);
  await call("open_binary", { path: target, provider_id: "kuna" });
  await call("procedure_assembly", { procedure: "main" });
  const attempts = async (): Promise<readonly Attempt[]> =>
    (await readFile(join(output, "decompile-journal.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Attempt)
      .filter(({ address }) => address === "0x1080");
  return { kuna, output, client, call, attempts };
};

it("guides resume and retries only reported project failures", async () => {
  const { kuna, output, call, attempts } = await openKunaDirectory();
  const initial = parseEvidence(
    await call("decompile_all", { output_directory: output }),
  );
  expect(initial.normalized_result).toMatchObject({
    counts: { written: 2, failed: 2 },
    failures: expect.arrayContaining([
      expect.objectContaining({
        address: "0x1080",
        message: expect.stringContaining("retry_failed"),
      }),
      expect.objectContaining({ address: "0x2000", code: "no_pseudocode" }),
    ]),
  });
  const evidence = parseEvidence(
    await call("decompile_all", {
      output_directory: output,
      resume: true,
      retry_failed: "independent_fresh",
    }),
  );
  expect(evidence.normalized_result).toMatchObject({
    counts: { written: 1, failed: 1, skipped: 2 },
  });
  const { functions } = JSON.parse(
    await readFile(join(output, "decompile-index.json"), "utf8"),
  ) as { functions: Attempt[] };
  const latest = functions.find(({ address }) => address === "0x1080");
  const written = {
    status: "written",
    provider_source: {
      status: "reported",
      source: { kind: "single-function-decompile" },
    },
  };
  expect(latest).toMatchObject(written);
  expect(functions.find(({ address }) => address === "0x2000")).toMatchObject({
    status: "failed",
    pseudocode_absence: { kind: "not-in-export" },
  });
  const recorded = await attempts();
  expect(recorded).toMatchObject([
    {
      ...PROJECT_FAILURE,
      failure: { message: expect.stringContaining("retry_failed") },
    },
    {
      ...PROJECT_FAILURE,
      provider_source: { status: "reported", source: { kind: "file-range" } },
    },
    written,
  ]);
  const reason = recorded[0]?.pseudocode_absence?.reason;
  expect(reason).toEqual(expect.any(String));
  expect(recorded[0]?.limitations).toContain(reason);
  expect(latest?.limitations).not.toContain(reason);
  expect(
    (await fakeKunaCalls(kuna))
      .filter(({ argv }) => argv[0] === "decompile")
      .map(({ argv }) => argv[2]),
  ).toEqual(["0x1080"]);
});

it("retains the project failure when the independent retry times out", async () => {
  const { output, call, attempts } = await openKunaDirectory({
    decompile: "hang",
    timeoutMs: "300",
  });
  const evidence = parseEvidence(
    await call("decompile_all", { output_directory: output, ...RETRY }),
  );
  expect(evidence.normalized_result).toMatchObject({
    counts: { written: 0, failed: 1 },
    failures: [{ address: "0x1080", code: "deadline" }],
  });
  expect(await attempts()).toMatchObject([
    PROJECT_FAILURE,
    { status: "failed", failure: { code: "deadline" } },
  ]);
});

it("retains the project failure when cancellation stops the independent retry", async () => {
  const { kuna, output, client, call, attempts } = await openKunaDirectory({
    decompile: "hang",
    timeoutMs: "10000",
  });
  const controller = new AbortController();
  const pending = client
    .callTool(
      {
        name: "decompile_all",
        arguments: { output_directory: output, ...RETRY },
      },
      { signal: controller.signal, timeout: 15000 },
    )
    .catch(() => undefined);
  try {
    const launched = waitFor(
      async () => {
        expect(
          (await fakeKunaCalls(kuna)).some(
            ({ argv }) => argv[0] === "decompile" && argv[2] === "0x1080",
          ),
        ).toBe(true);
      },
      { interval: 20 },
    );
    await awaitAcknowledgement(launched, pending, "independent retry launch");
  } finally {
    controller.abort();
    await pending;
  }
  await call("close_binary");
  expect(await attempts()).toMatchObject([PROJECT_FAILURE]);
});

it("retains failed attempt and cleanup ownership when retry stop is unproven", async () => {
  const unproven = unprovenCleanupLauncher("decompile");
  const { output, client, call, attempts } = await openKunaDirectory({
    decompile: "hang",
    timeoutMs: "300",
    dependencies: { launcher: unproven.launcher, singleFunctionRuns: 1 },
  });
  try {
    const failed = await client.callTool({
      name: "decompile_all",
      arguments: { output_directory: output, ...RETRY },
    });
    expect(parseMcpToolError(failed).error.code).toBe("cleanup_incomplete");
    expect(await attempts()).toMatchObject([PROJECT_FAILURE]);
    const refused = await client.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(refused.isError).toBe(true);
  } finally {
    unproven.release();
  }
  await call("close_binary");
});
