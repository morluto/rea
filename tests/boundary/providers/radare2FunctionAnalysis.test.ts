import { describe, expect, it, onTestFinished, vi } from "vitest";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createRadare2FunctionAnalysis } from "../../../src/composition/radare2FunctionAnalysis.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { waitFor } from "../../support/testWait.js";
import { Radare2SessionManager } from "../../../src/radare2/Radare2SessionManager.js";
import { ReverseEngineeringService } from "../../../src/application/reverse/ReverseEngineeringService.js";
import {
  AnalysisOutputError,
  cancelledBy,
} from "../../../src/domain/analysisErrorCore.js";
import type { Radare2FunctionAnalysis } from "../../../src/application/reverse/Radare2FunctionAnalysisPort.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { err, ok, type Result } from "../../../src/domain/result.js";
import { unusedReverseEngineeringCommands } from "../../support/reverseEngineeringCompositionFixtures.js";

const provider = { id: "radare2", name: "Radare2", version: null } as const;

const createService = (
  requests: Array<{ path: string; function: string }>,
): ReverseEngineeringService =>
  new ReverseEngineeringService({
    commands: unusedReverseEngineeringCommands("/tmp/fixture"),
    digest: async () => "a".repeat(64),
    functionAnalysis: {
      analyze: async (request) => {
        requests.push({ path: request.path, function: request.function });
        return ok({
          provider,
          providerId: provider.id,
          function: request.function,
          disassembly: [{ offset: 0, disasm: "ret" }],
          call_graph: { blocks: [] },
          xrefs: [],
          pseudo_code: "int main(void) { return 0; }",
          command_records: [],
          limitations: [],
        });
      },
      retryCleanup: async () => ok(null),
      pendingCleanupOwners: () => [],
    },
  });

describe("analyze_function_with_radare2", () => {
  it("assembles the dossier as digest-bound Evidence", async () => {
    const requests: Array<{ path: string; function: string }> = [];
    const service = createService(requests);
    const result = await service.analyzeFunctionWithRadare2({
      path: "/tmp/fixture",
      function: "main",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      provider: { id: "radare2" },
      predicate_type: "rea.reverse-engineering.function-analysis",
      operation: "analyze_function_with_radare2",
      parameters: { path: "/tmp/fixture", function: "main" },
      normalized_result: {
        function: "main",
        pseudo_code: "int main(void) { return 0; }",
      },
      subject: { identity: { kind: "file", sha256: "a".repeat(64) } },
    });
    expect(requests).toEqual([{ path: "/tmp/fixture", function: "main" }]);
    await service.close();
  });

  it("rejects an empty function selector", async () => {
    const service = createService([]);
    const result = await service.analyzeFunctionWithRadare2({
      path: "/tmp/fixture",
      function: "",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisInputError");
    await service.close();
  });

  it("reports the capability as unavailable without a workflow", async () => {
    const service = new ReverseEngineeringService({
      commands: unusedReverseEngineeringCommands("/tmp/fixture"),
    });
    const result = await service.analyzeFunctionWithRadare2({
      path: "/tmp/fixture",
      function: "main",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
    await service.close();
  });

  it("cancels an in-flight dossier when the service closes", async () => {
    let started!: () => void;
    const analyzing = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const service = new ReverseEngineeringService({
      commands: unusedReverseEngineeringCommands("/tmp/fixture"),
      digest: async () => "a".repeat(64),
      functionAnalysis: {
        analyze: async (request) => {
          started();
          const signal = request.signal;
          if (signal === undefined) throw new Error("expected an owner signal");
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else
              signal.addEventListener("abort", () => resolve(), { once: true });
          });
          await finished;
          return err(cancelledBy("analyze_function_with_radare2", signal));
        },
        retryCleanup: async () => ok(null),
        pendingCleanupOwners: () => [],
      },
    });

    const pending = service.analyzeFunctionWithRadare2({
      path: "/tmp/fixture",
      function: "main",
    });
    await analyzing;

    let settled = false;
    const closing = service.close().then(() => {
      settled = true;
      return "closed" as const;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    finish();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error._tag).toBe("AnalysisCancelledError");
    await expect(closing).resolves.toBe("closed");
    expect(settled).toBe(true);
  });

  it("refuses a dossier after the service closed", async () => {
    const service = createService([]);
    await service.close();
    const result = await service.analyzeFunctionWithRadare2({
      path: "/tmp/fixture",
      function: "main",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisOutputError");
    expect(result.error.message).toContain("closed");
  });

  it("retries retained dossier cleanup when the service closes", async () => {
    let retried = 0;
    const service = new ReverseEngineeringService({
      commands: unusedReverseEngineeringCommands("/tmp/fixture"),
      functionAnalysis: {
        analyze: async () => {
          throw new Error("no dossier should start");
        },
        retryCleanup: async () => {
          retried += 1;
          return err(
            new AnalysisOutputError(
              "analyze_function_with_radare2",
              "dossier session still owns a process",
              {
                cleanup: {
                  reason: "the dossier session stop is unconfirmed",
                  resources: ["session-1"],
                },
              },
            ),
          );
        },
        pendingCleanupOwners: () => [{}],
      },
    });
    await expect(service.close()).rejects.toThrow(
      "dossier session still owns a process",
    );
    expect(retried).toBe(1);
  });

  it("rejects a dossier beyond the shared active-operation limit", async () => {
    const releases: Array<() => void> = [];
    const service = new ReverseEngineeringService({
      commands: unusedReverseEngineeringCommands("/tmp/fixture"),
      digest: async () => "a".repeat(64),
      functionAnalysis: {
        analyze: () =>
          new Promise<Result<Radare2FunctionAnalysis, AnalysisError>>(
            (resolve) => {
              releases.push(() =>
                resolve(
                  err(
                    new AnalysisOutputError(
                      "analyze_function_with_radare2",
                      "released by test",
                    ),
                  ),
                ),
              );
            },
          ),
        retryCleanup: async () => ok(null),
        pendingCleanupOwners: () => [],
      },
    });

    const running = Array.from({ length: 8 }, () =>
      service.analyzeFunctionWithRadare2({
        path: "/tmp/fixture",
        function: "main",
      }),
    );
    for (let attempt = 0; releases.length < 8 && attempt < 400; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));

    const overflow = await service.analyzeFunctionWithRadare2({
      path: "/tmp/fixture",
      function: "main",
    });
    expect(overflow.ok).toBe(false);
    if (overflow.ok)
      throw new Error("expected the ninth dossier to be refused");
    expect(overflow.error._tag).toBe("AnalysisResourceConstraintError");

    releases.forEach((release) => release());
    await Promise.allSettled(running);
    await service.close();
  });

  it.skipIf(process.platform === "win32")(
    "records a failed pseudo-code command as a dossier limitation",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-dossier-");
      const script = join(directory, "fake-radare2");
      const artifact = join(directory, "fixture.bin");
      await writeFile(artifact, "fixture");
      await writeFile(
        script,
        `#!/usr/bin/env node
if (process.argv.includes("-version")) {
  process.stdout.write("radare2 6.2.6 +0 abi:174 @ darwin-arm_64\\n");
  process.exit(0);
}
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    let command = "";
    try { command = JSON.parse(line).cmd ?? ""; } catch { continue; }
    let res = "";
    let error = false;
    if (command.startsWith("pdfj")) res = "[]";
    else if (command.startsWith("agcj")) res = "[]";
    else if (command.startsWith("axtj")) res = "[]";
    else if (command.startsWith("pdc")) error = true;
    process.stdout.write(JSON.stringify({ res, error, value: 0, code: 0 }) + "\\0");
  }
});
`,
      );
      await chmod(script, 0o755);
      const port = createRadare2FunctionAnalysis({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });

      const result = await port.analyze({ path: artifact, function: "main" });
      expect(result.ok).toBe(true);
      if (!result.ok) throw result.error;
      expect(
        result.value.limitations.some((limitation) =>
          limitation.startsWith("pseudo_code: radare2 reported an error"),
        ),
      ).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails the dossier when the analysis setup reports an error",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-dossier-aaa-");
      const script = join(directory, "fake-radare2");
      const artifact = join(directory, "fixture.bin");
      await writeFile(artifact, "fixture");
      await writeFile(
        script,
        `#!/usr/bin/env node
if (process.argv.includes("-version")) {
  process.stdout.write("radare2 6.2.6 +0 abi:174 @ darwin-arm_64\\n");
  process.exit(0);
}
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    let command = "";
    try { command = JSON.parse(line).cmd ?? ""; } catch { continue; }
    let res = "";
    let error = false;
    if (command === "aaa") error = true;
    else if (command.startsWith("pdfj")) res = "[]";
    else if (command.startsWith("agcj")) res = "[]";
    else if (command.startsWith("axtj")) res = "[]";
    process.stdout.write(JSON.stringify({ res, error, value: 0, code: 0 }) + "\\0");
  }
});
`,
      );
      await chmod(script, 0o755);
      const port = createRadare2FunctionAnalysis({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });

      const result = await port.analyze({ path: artifact, function: "main" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected the dossier to fail");
      expect(result.error.message).toContain("analysis (aaa) failed");
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps 64-bit instruction addresses exact in the dossier views",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-dossier-64-");
      const script = join(directory, "fake-radare2");
      const artifact = join(directory, "fixture.bin");
      await writeFile(artifact, "fixture");
      const ops = '[{"offset":9007199254740993,"disasm":"ret"}]';
      await writeFile(
        script,
        `#!/usr/bin/env node
if (process.argv.includes("-version")) {
  process.stdout.write("radare2 6.2.6 +0 abi:174 @ darwin-arm_64\\n");
  process.exit(0);
}
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    let command = "";
    try { command = JSON.parse(line).cmd ?? ""; } catch { continue; }
    let res = "";
    let error = false;
    if (command.startsWith("pdfj")) res = ${JSON.stringify(ops)};
    else if (command.startsWith("agcj"))
      res = JSON.stringify([{ name: "main", address: 4096, imports: [{ address: 12288, name: "helper" }] }]);
    else if (command.startsWith("axtj")) res = "[]";
    else if (command.startsWith("pdc")) res = "int main(void) { return 0; }";
    process.stdout.write(JSON.stringify({ res, error, value: 0, code: 0 }) + "\\0");
  }
});
`,
      );
      await chmod(script, 0o755);
      const port = createRadare2FunctionAnalysis({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });

      const result = await port.analyze({ path: artifact, function: "main" });
      expect(result.ok).toBe(true);
      if (!result.ok) throw result.error;
      expect(result.value.disassembly).toEqual([
        { offset: "9007199254740993", disasm: "ret" },
      ]);
      expect(result.value.call_graph).toEqual([
        {
          name: "main",
          address: 4096,
          imports: [{ address: 12288, name: "helper" }],
        },
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "retains each raw command reply in the dossier",
    async () => {
      const directory = await createTestTempDirectory("rea-r2-dossier-raw-");
      const script = join(directory, "fake-radare2");
      const artifact = join(directory, "fixture.bin");
      await writeFile(artifact, "fixture");
      await writeFile(
        script,
        `#!/usr/bin/env node
if (process.argv.includes("-version")) {
  process.stdout.write("radare2 6.2.6 +0 abi:174 @ darwin-arm_64\\n");
  process.exit(0);
}
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    let command = "";
    try { command = JSON.parse(line).cmd ?? ""; } catch { continue; }
    let res = "";
    if (command === "aaa") res = "analysis output";
    else if (command.startsWith("pdfj")) res = "[]";
    else if (command.startsWith("agcj")) res = "[]";
    else if (command.startsWith("axtj")) res = "[]";
    else if (command.startsWith("pdc")) res = "int main(void) { return 0; }";
    process.stdout.write(JSON.stringify({ res, error: false, value: 0, code: 0, logs: [{ type: "INFO", message: "noted" }] }) + "\\0");
  }
});
`,
      );
      await chmod(script, 0o755);
      const port = createRadare2FunctionAnalysis({
        REA_R2_COMMAND: script,
        PATH: process.env.PATH ?? "",
      });

      const result = await port.analyze({ path: artifact, function: "main" });
      expect(result.ok).toBe(true);
      if (!result.ok) throw result.error;
      expect(result.value.command_records).toHaveLength(5);
      expect(result.value.command_records[0]).toMatchObject({
        view: "analysis",
        command: "aaa",
        completed: true,
        command_error: false,
        output: "analysis output",
        logs: [{ type: "INFO", message: "noted" }],
      });
      expect(result.value.command_records.map(({ view }) => view)).toEqual([
        "analysis",
        "disassembly",
        "call_graph",
        "xrefs",
        "pseudo_code",
      ]);
      expect(result.value.command_records[4]?.output).toContain("main(void)");
    },
  );

  it("retries a manager another dossier retained while a retry awaited its stop", async () => {
    const managers: Radare2SessionManager[] = [];
    const closeAll = vi
      .spyOn(Radare2SessionManager.prototype, "closeAll")
      .mockImplementation(async function (this: Radare2SessionManager) {
        managers.push(this);
        throw new Error("dossier session stop is unconfirmed");
      });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retryCleanupFailures = vi
      .spyOn(Radare2SessionManager.prototype, "retryCleanupFailures")
      .mockImplementation(async function (this: Radare2SessionManager) {
        if (this === managers[0]) {
          await gate;
          return ok(null);
        }
        return err(
          new AnalysisOutputError(
            "analyze_function_with_radare2",
            "second dossier session still owns a process",
          ),
        );
      });
    onTestFinished(() => {
      closeAll.mockRestore();
      retryCleanupFailures.mockRestore();
    });
    const port = createRadare2FunctionAnalysis({
      REA_R2_COMMAND: "/nonexistent/radare2",
      PATH: "",
    });
    const request = { path: "/tmp/fixture", function: "main" };
    expect((await port.analyze(request)).ok).toBe(false);
    expect(managers).toHaveLength(1);

    const retrying = port.retryCleanup();
    await waitFor(() => expect(retryCleanupFailures).toHaveBeenCalledTimes(1));
    expect((await port.analyze(request)).ok).toBe(false);
    expect(managers).toHaveLength(2);
    release();

    const retried = await retrying;
    expect(retried.ok).toBe(false);
    if (!retried.ok)
      expect(retried.error.message).toContain("second dossier session");
  });
});
