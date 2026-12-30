import { randomBytes } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { expect, it } from "vitest";

import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { createCli } from "../../../src/cli.js";
import {
  budgetUndeliveredFailure,
  publishCliEvidenceOutcome,
} from "../../../src/cli/analysisEvidenceDelivery.js";
import { withCliEvidencePublication } from "../../../src/cli/cliEvidencePublication.js";
import { createCliShell } from "../../../src/cli/cliShell.js";
import { cliFailureOutcome } from "../../../src/cliLogging.js";
import { cliRetainedEvidenceDirectory } from "../../../src/cli/cliEvidenceRetention.js";
import { registerPcapCommands } from "../../../src/cli/pcapCommands.js";
import {
  FAILURE_DELIVERY,
  OMITTED_FAILURE_DETAILS,
  PARTIAL_OBSERVATION_DELIVERY,
} from "../../../src/domain/agentResultBudget.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import type { PcapRequest } from "../../../src/domain/pcap/pcapAnalysis.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { createByteEntropyService } from "../../../src/composition/binaryDiagnostics/byteEntropy.js";
import { err } from "../../../src/domain/result.js";
import type { RequestAnalysisPort } from "../../../src/ports/AnalysisProvider.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

type Failure = {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
};

const CAPTURED = "x".repeat(DEFAULT_AGENT_RESULT_BUDGET_BYTES * 2);

const capacityFailure = (captured: string) =>
  new AnalysisResourceConstraintError(
    "inspect_pcap_capture",
    "capacity",
    "The fixture reader stopped at its output limit.",
    { captured_stdout: captured },
  );

const workspace = async (
  failure: AnalysisError = capacityFailure(CAPTURED),
) => {
  const root = await createTestTempDirectory("rea-undelivered-failure-");
  const capture = join(root, "capture.pcap");
  await writeFile(capture, "capture");
  const environment = {
    HOME: root,
    XDG_CACHE_HOME: join(root, "cache"),
    NO_UPDATE_NOTIFIER: "1",
  };
  const stop = async () => err(failure);
  const provider = {
    id: "pcap",
    execute: stop,
    analyze: stop,
    close: async () => undefined,
  } as unknown as RequestAnalysisPort<PcapRequest>;
  const cli = createCliShell({
    selectedEnvironment: environment,
    registrations: [],
  });
  registerPcapCommands(cli, pino({ enabled: false }), environment, provider);
  const run = async (...flags: readonly string[]) => {
    const previous = process.exitCode;
    let stdout = "";
    try {
      await cli.serve(["inspect-pcap-capture", capture, "--json", ...flags], {
        env: environment,
        exit: () => undefined,
        stdout: (text) => {
          stdout += text;
        },
      });
      return { stdout, failure: JSON.parse(stdout) as Failure };
    } finally {
      process.exitCode = previous;
    }
  };
  const retained = () =>
    readdir(cliRetainedEvidenceDirectory(environment, process.platform)).catch(
      () => [],
    );
  return { run, retained };
};

it("bounds an over-budget failure of a command that declares no Evidence delivery", async () => {
  const { run, retained } = await workspace();
  const { stdout, failure } = await run();
  expect(Buffer.byteLength(JSON.stringify(failure))).toBeLessThanOrEqual(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  );
  expect(stdout).not.toContain(CAPTURED);
  expect(failure.code).toBe("resource_constraint");
  expect(failure.details[OMITTED_FAILURE_DETAILS]).toEqual(["reported_limits"]);
  expect(await retained()).toHaveLength(1);

  const delivery = failure.details[FAILURE_DELIVERY] as {
    readonly retained: string;
    readonly next: { readonly arguments: Readonly<Record<string, unknown>> };
  };
  expect(delivery.retained).toBe("cache-file");
  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await inspectAnalysisView({
      ...delivery.next.arguments,
      view: { kind: "evidence-json", offset },
    });
    if (!page.ok) throw page.error;
    const { text, coverage } = page.value.normalized_result as unknown as {
      readonly text: string;
      readonly coverage: { readonly next_offset: number | null };
    };
    pages.push(text);
    offset = coverage.next_offset;
  }
  expect(JSON.parse(pages.join(""))).toMatchObject({
    operation: "cli_command_error",
    normalized_result: {
      code: "resource_constraint",
      details: { reported_limits: { captured_stdout: CAPTURED } },
    },
  });
});

it.each([
  ["--no-retain", CAPTURED, ["--no-retain"]],
  ["a failure within the budget", "short", []],
] as const)(
  "prints the complete failure and writes nothing for %s",
  async (_, captured, flags) => {
    const { run, retained } = await workspace(capacityFailure(captured));
    const { failure } = await run(...flags);
    expect(failure.details.reported_limits).toEqual({
      captured_stdout: captured,
    });
    expect(failure.details[FAILURE_DELIVERY]).toBeUndefined();
    expect(await retained()).toEqual([]);
  },
);

const unfinished = Array.from({ length: 1000 }, () => ({ kind: "wait" }));

const serve = async (argv: readonly string[], root: string) => {
  const environment = {
    HOME: root,
    USERPROFILE: root,
    XDG_CACHE_HOME: join(root, "cache"),
    NO_UPDATE_NOTIFIER: "1",
  };
  const previous = process.exitCode;
  let stdout = "";
  try {
    await createCli(environment).serve([...argv, "--json"], {
      env: environment,
      exit: () => undefined,
      stdout: (text) => {
        stdout += text;
      },
    });
  } finally {
    process.exitCode = previous;
  }
  return JSON.parse(stdout) as Failure;
};

it.each([
  [
    "capture-native-ui-scenario",
    [
      "/nonexistent/app",
      "--pid",
      "1",
      "--window-id",
      "1",
      "--steps",
      JSON.stringify(unfinished),
    ],
  ],
  ["validate-browser-scenario", [JSON.stringify({ actions: unfinished })]],
] as const)(
  "bounds an over-budget input refusal of %s",
  async (command, argv) => {
    const root = await createTestTempDirectory("rea-input-refusal-");
    const failure = await serve([command, ...argv], root);
    expect(failure.code).toBe("invalid_request");
    expect(Buffer.byteLength(JSON.stringify(failure))).toBeLessThanOrEqual(
      DEFAULT_AGENT_RESULT_BUDGET_BYTES,
    );
    expect(failure.details).toMatchObject({
      [OMITTED_FAILURE_DETAILS]: ["issues"],
      [FAILURE_DELIVERY]: { retained: "cache-file" },
    });
  },
);

it("prints a refusal whole when its document asks for complete detail", async () => {
  const root = await createTestTempDirectory("rea-document-detail-");
  const document = {
    detail: "complete",
    ...Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [
        `unknown_${String(index)}`,
        index,
      ]),
    ),
  };
  const failure = await serve(
    ["match-native-functions", JSON.stringify(document)],
    root,
  );
  expect(Buffer.byteLength(JSON.stringify(failure))).toBeGreaterThan(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  );
  expect(failure.details[FAILURE_DELIVERY]).toBeUndefined();
  expect(await readdir(root)).toEqual([]);
});

it("writes no refusal into an input directory its document names", async () => {
  const root = await createTestTempDirectory("rea-document-input-");
  const application = join(root, "application");
  await mkdir(application);
  const failure = await serve(
    [
      "capture-electron-scenario",
      JSON.stringify({
        application_path: application,
        application_root: application,
        actions: unfinished,
      }),
    ],
    application,
  );
  expect(failure.code).toBe("invalid_request");
  expect(failure.details.issues).toBeDefined();
  expect(failure.details.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: ["executable_path"],
        reason: "missing_argument",
      }),
    ]),
  );
  expect(failure.details[FAILURE_DELIVERY]).toBeUndefined();
  expect(await readdir(application)).toEqual([]);
});

it("keeps the delivery a command already chose for its own failure", async () => {
  const directory = join(
    await createTestTempDirectory("rea-settled-failure-"),
    "evidence",
  );
  const operation = "match_native_functions";
  const { signal } = new AbortController();
  const outcome = cliFailureOutcome(
    new AnalysisResourceConstraintError(
      operation,
      "capacity",
      "The fixture matcher stopped at its limit.",
      { captured_stdout: CAPTURED },
    ),
  );
  const finished = await withCliEvidencePublication(
    async () =>
      budgetUndeliveredFailure(
        await publishCliEvidenceOutcome(outcome, {
          operation,
          signal,
          detail: "complete",
          evidenceOutput: undefined,
        }),
        {
          operation,
          signal,
          values: {},
          inputPaths: () => {
            throw new Error("A settled failure must not read caller inputs");
          },
        },
      ),
    { retention: { directory, capBytes: 1024 * 1024 * 1024 } },
  );
  expect(finished.value).toEqual(outcome.value);
  await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("names only options the command has when it saves partial Evidence", async () => {
  const target = join(
    await createTestTempDirectory("rea-partial-evidence-"),
    "bytes",
  );
  await writeFile(target, randomBytes(1024 * 1024));
  const partial = await createByteEntropyService().inspect({
    path: target,
    block_size: 256,
  });
  if (!partial.ok) throw partial.error;
  const { run } = await workspace(
    new AnalysisResourceConstraintError(
      "inspect_pcap_capture",
      "capacity",
      "The fixture reader stopped after its observation.",
      {},
    ).retainPartialObservation(partial.value),
  );
  const { failure } = await run();
  const delivery = failure.details[PARTIAL_OBSERVATION_DELIVERY] as {
    readonly retained: string;
    readonly note: string;
  };
  expect(delivery.retained).toBe("cache-file");
  expect(delivery.note).toContain("--no-retain");
  expect(delivery.note).not.toMatch(/--detail|--evidence_output/u);
});

it.each([
  ["the caller asked for complete detail", { detail: "complete" }],
  ["the caller marked a value sensitive", { sensitiveValue: ["secret"] }],
])("keeps the failure whole and unsaved when %s", async (_, values) => {
  const directory = join(
    await createTestTempDirectory("rea-whole-failure-"),
    "evidence",
  );
  const outcome = cliFailureOutcome(
    new AnalysisResourceConstraintError(
      "inspect_pcap_capture",
      "capacity",
      "The fixture reader stopped at its output limit.",
      { captured_stdout: CAPTURED },
    ),
  );
  const finished = await withCliEvidencePublication(
    () =>
      budgetUndeliveredFailure(outcome, {
        operation: "inspect_pcap_capture",
        signal: new AbortController().signal,
        values,
        inputPaths: () => {
          throw new Error("A settled failure must not read caller inputs");
        },
      }),
    { retention: { directory, capBytes: 1024 * 1024 * 1024 } },
  );
  expect(finished.value).toEqual(outcome.value);
  await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" });
});
