import { answeringLimiterProbes } from "../../support/evm/answeringLimiterProbes.js";
import { EVMOLE_VERSION } from "../../../src/evm/EvmoleProviderIdentity.js";
import { emptyEvmoleReplyJson } from "../../fixtures/evm/interface.js";
import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { createHash } from "node:crypto";
import { access, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { evmInterfaceSchema } from "../../../src/domain/evm/evmInterface.js";
import { EvmoleInterfaceProvider } from "../../../src/evm/EvmoleInterfaceProvider.js";
import {
  MAX_EVM_WORKER_REQUEST_BYTES,
  evmWorkerRequestSchema,
} from "../../../src/evm/EvmInterfaceWorkerContract.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { linuxResourceFailureFixture } from "../../fixtures/resourceFailureFixture.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { waitForProviderProcessReady } from "../../fixtures/providerProcess.js";
import { processHasStopped } from "../../support/process/observePosixProcess.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { SOLC_JSON_LIMITS } from "../../../src/domain/evm/solcCompilerJson.js";
import { EvmInterfaceService } from "../../../src/application/evm/EvmInterfaceService.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const unsupportedHost = process.platform !== "linux" || process.arch !== "x64";
const fixture = async () => {
  const workspace = await createTestWorkspace("rea-evm-interface-boundary-");
  onTestFinished(() => removeTestWorkspace(workspace.root));
  const path = join(workspace.root, "selected.hex");
  await writeFile(path, "0x60006000f3\n");
  return { path, root: workspace.root };
};

it.runIf(unsupportedHost)(
  "names the host requirement instead of asking for another target",
  async () => {
    const result = await new EvmoleInterfaceProvider({}).inspect({
      path: "/selected.hex",
      encoding: "hex",
    });
    if (result.ok) throw new Error("Expected a host refusal");
    expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({ code: "capability_unavailable" });
    expect(projected.message).toContain("Linux x64");
    expect(projected.remediation.action).toContain("Linux x64");
  },
);

it.runIf(!unsupportedHost).each(["SIGXCPU", "SIGXFSZ", "EFBIG"] as const)(
  "preserves %s with configured limits distinct from unknown effective limits",
  async (failure) => {
    const { path } = await fixture();
    let ownedPath = "";
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        ownedPath = spawn.cwd ?? "";
        if (failure === "EFBIG")
          await writeFile(join(ownedPath, "resource.failure"), "F");
        return spawnOwnedProviderProcess({
          ...spawn,
          ...linuxResourceFailureFixture(failure),
        });
      }),
    );
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected observed resource failure");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: failure === "SIGXCPU" ? "cpu" : "file-size",
        reported_limits: {
          configured_soft_limits: { cpu_seconds: expect.any(Number) },
          effective_soft_limits: null,
        },
        captured_output: { stdout: "resource diagnostic", truncated: false },
      },
    });
    expect(result.error.message).toContain(
      failure === "EFBIG" ? "exact write failure cause" : failure,
    );
    await expect(access(ownedPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost).each(["missing", "wrong"])(
  "does not classify a launcher exit 76 with %s worker failure evidence",
  async (scenario) => {
    const { path } = await fixture();
    let ownedPath = "";
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        ownedPath = spawn.cwd ?? "";
        if (scenario === "wrong")
          await writeFile(
            join(ownedPath, "resource.failure"),
            Buffer.from([0xc6]),
          );
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: [
            "-e",
            'process.stdout.write("launcher failure", () => { process.exitCode = 76; });',
          ],
        });
      }),
    );
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected launcher failure");
    expect(projectAnalysisError(result.error).code).toBe("execution_failure");
    expect(result.error).toMatchObject({
      capturedOutput: { stdout: "launcher failure", truncated: false },
      diagnostics: {
        file_size_failure_marker: {
          verified: false,
          failure: expect.any(String),
        },
      },
    });
    await expect(access(ownedPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost)(
  "retains actual diagnostic truncation when overflow and process cleanup both fail",
  async () => {
    const { path } = await fixture();
    let ownedPath = "";
    let failCleanup = true;
    let launches = 0;
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        launches += 1;
        ownedPath = spawn.cwd ?? "";
        const launched = await spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", 'process.stdout.write("x".repeat(1048577))'],
        });
        const cleanupOwned =
          launched.cleanup ??
          (() => cleanupOwnedProcessGroup(launched.ownership));
        return {
          ...launched,
          cleanup: async () => {
            const cleaned = await cleanupOwned();
            if (failCleanup)
              throw new Error("injected post-cleanup reporting failure");
            return cleaned;
          },
        };
      }),
    );
    onTestFinished(async () => {
      failCleanup = false;
      await provider.close();
    });
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected compounded lifecycle failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    const cleanup = z
      .object({
        reason: z.string(),
        previous_error: z.object({
          code: z.string(),
          category: z.string(),
          message: z.string(),
          details: z.record(z.string(), z.unknown()).optional(),
        }),
        captured_output: z.object({
          truncated: z.boolean(),
          stderr: z.literal(""),
          stdout: z.string().transform((value) => Buffer.byteLength(value)),
        }),
      })
      .parse(projectAnalysisError(result.error).details?.["diagnostics"]);
    expect(cleanup).toEqual({
      reason: "injected post-cleanup reporting failure",
      previous_error: expect.objectContaining({ code: "resource_constraint" }),
      captured_output: { truncated: true, stderr: "", stdout: 1048576 },
    });
    expect(cleanup.previous_error.details?.["captured_output"]).toBeUndefined();
    expect(JSON.stringify(cleanup.previous_error)).not.toContain(
      "x".repeat(256),
    );
    expect(result.error.cleanupResources).toContain(ownedPath);
    await access(ownedPath);
    const blocked = await provider.inspect({ path, encoding: "hex" });
    expect(blocked.ok).toBe(false);
    expect(launches).toBe(1);
    await expect(provider.close()).rejects.toMatchObject({
      cleanupIncomplete: true,
    });
    failCleanup = false;
    await provider.close();
    await expect(access(ownedPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost).each(["completed", "malformed-reply"] as const)(
  "retains worker facts or its primary reply failure while process cleanup is unresolved: %s",
  async (scenario) => {
    const { path } = await fixture();
    let ownedRoot = "";
    let denyRootClose = true;
    let launches = 0;
    let mayClean = false;
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        launches += 1;
        ownedRoot = spawn.cwd ?? "";
        const requestPath = spawn.arguments.at(-1);
        if (requestPath === undefined) throw new Error("Request missing");
        const request = evmWorkerRequestSchema.parse(
          JSON.parse(await readFile(requestPath, "utf8")),
        );
        if (scenario === "malformed-reply")
          await writeFile(request.reply_path, "malformed worker reply");
        else {
          await writeFile(request.reply_path, emptyEvmoleReplyJson());
        }
        const launched = await spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", 'process.stderr.write("worker completed")'],
        });
        const cleanup =
          launched.cleanup ??
          (() => cleanupOwnedProcessGroup(launched.ownership));
        return {
          ...launched,
          cleanup: async () => {
            const stopped = await cleanup();
            if (!mayClean) throw new Error("injected retained cleanup failure");
            return stopped;
          },
        };
      }),
      async () => {
        const root = await PrivateRuntimeRoot.create({
          prefix: "rea-evm-mixed-cleanup-",
        });
        ownedRoot = root.path;
        const close = root.close.bind(root);
        return {
          path: root.path,
          close: async () => {
            if (denyRootClose) {
              denyRootClose = false;
              throw new Error("injected retained root cleanup failure");
            }
            await close();
          },
        };
      },
    );
    onTestFinished(async () => {
      mayClean = true;
      await provider.close();
    });

    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok)
      throw new Error("Expected process cleanup to remain visible");
    expect(result.error).toMatchObject({ cleanupIncomplete: true });
    const projected = projectAnalysisError(result.error);
    expect(projected.details?.["diagnostics"]).toMatchObject({
      reason: "injected retained cleanup failure",
      captured_output: { stderr: "worker completed", truncated: false },
      ...(scenario === "malformed-reply"
        ? { previous_error: { code: "unreadable_output" } }
        : { previous_error: null }),
    });
    if (scenario === "completed")
      expect(result.error.partialObservation).toMatchObject({
        normalized_result: {
          bytecode: { hex: "60006000f3" },
          evidence_kind: "inferred",
        },
      });
    else expect(result.error.partialObservation).toBeUndefined();
    await access(ownedRoot);

    const blocked = await provider.inspect({ path, encoding: "hex" });
    expect(blocked.ok).toBe(false);
    expect(launches).toBe(1);
    mayClean = true;
    await expect(provider.close()).rejects.toMatchObject({
      cleanupIncomplete: true,
      cleanupResources: [ownedRoot],
    });
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toContain(ownedRoot);
    await provider.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.cleanupResources).toEqual([]);
    expect(projectAnalysisError(result.error).code).toBe(
      scenario === "malformed-reply"
        ? "unreadable_output"
        : "execution_failure",
    );
    await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost).each([1048576, 1048577])(
  "keeps complete diagnostics or rejects a valid worker reply with %s diagnostic bytes",
  async (size) => {
    const { path } = await fixture();
    let ownedPath = "";
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        ownedPath = spawn.cwd ?? "";
        const requestPath = spawn.arguments.at(-1);
        if (requestPath === undefined) throw new Error("Request missing");
        const request = evmWorkerRequestSchema.parse(
          JSON.parse(await readFile(requestPath, "utf8")),
        );
        await writeFile(request.reply_path, emptyEvmoleReplyJson());
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: [
            "-e",
            `process.stderr.write("x".repeat(${String(size)}))`,
          ],
        });
      }),
    );
    const result = await provider.inspect({ path, encoding: "hex" });
    if (size === 1048576) {
      if (!result.ok) throw result.error;
      const report = evmInterfaceSchema.parse(result.value.result);
      expect(report.diagnostics.stderr).toHaveLength(size);
      expect(report.diagnostics.truncated).toBe(false);
    } else {
      if (result.ok)
        throw new Error("Expected explicit diagnostic budget failure");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "resource_constraint",
        details: {
          reported_limits: {
            parameter: "producer_limits.diagnostic_bytes",
          },
          captured_output: { truncated: true },
        },
      });
    }
    await expect(access(ownedPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it
  .runIf(!unsupportedHost)
  .each([
    "success",
    "malformed",
    "unsupported",
    "output-limit",
    "wrong-version",
    "wrong-decoded-carrier",
    "broken-reply",
    "invalid-utf8",
    "literal-replacement",
    "bom-reply",
    "out-of-range-body",
  ])(
  "binds source carrier/worker representation and releases owned files: %s",
  async (scenario) => {
    const { path } = await fixture();
    let ownedRoot = "";
    const provider = new EvmoleInterfaceProvider(
      { NODE_OPTIONS: "--inspect=0" },
      answeringLimiterProbes(async (spawn) => {
        ownedRoot = spawn.cwd ?? "";
        expect(spawn.hostEnvironment?.NODE_OPTIONS).toBeUndefined();
        expect(spawn.arguments).toContain("--as=3221225472:");
        expect(spawn.arguments).toContain("--disable-wasm-trap-handler");
        const requestPath = spawn.arguments.at(-1);
        if (requestPath === undefined) throw new Error("request missing");
        const request = evmWorkerRequestSchema.parse(
          JSON.parse(await readFile(requestPath, "utf8")),
        );
        expect(request.encoding).toBe("hex");
        expect(await readFile(request.snapshot_path, "utf8")).toBe(
          "0x60006000f3\n",
        );
        const hex = scenario === "wrong-decoded-carrier" ? "00" : "60006000f3";
        const bytes = Buffer.from(hex, "hex");
        const encodedReplies: Partial<Record<string, string | Buffer>> = {
          "invalid-utf8": Buffer.concat([
            Buffer.from('{"ok":false,"reason":"malformed","message":"'),
            Buffer.from([0xff]),
            Buffer.from('"}'),
          ]),
          "literal-replacement": JSON.stringify({
            ok: false,
            reason: "malformed",
            message: "valid �",
          }),
          "bom-reply":
            '\uFEFF{"ok":false,"reason":"malformed","message":"valid"}',
        };
        const encodedReply = encodedReplies[scenario];
        if (encodedReply !== undefined)
          await writeFile(request.reply_path, encodedReply);
        else {
          await writeFile(
            request.reply_path,
            scenario === "broken-reply"
              ? "broken"
              : JSON.stringify(
                  ["malformed", "unsupported", "output-limit"].includes(
                    scenario,
                  )
                    ? {
                        ok: false,
                        reason: scenario,
                        message:
                          scenario === "output-limit"
                            ? "Complete interface evidence exceeds the 16 MiB reply budget."
                            : "Malformed hex carrier.",
                      }
                    : {
                        ok: true,
                        version:
                          scenario === "wrong-version"
                            ? "0.0.0"
                            : EVMOLE_VERSION,
                        bytecode: {
                          sha256: createHash("sha256")
                            .update(bytes)
                            .digest("hex"),
                          bytes: bytes.length,
                          hex,
                        },
                        raw: {
                          functions:
                            scenario === "out-of-range-body"
                              ? [
                                  {
                                    selector: "aabbccdd",
                                    bytecodeOffset: 5,
                                    dispatch: "abi",
                                  },
                                ]
                              : [],
                        },
                      },
                ),
          );
        }
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", 'process.stderr.write("upstream warning")'],
        });
      }),
    );
    const result = await provider.inspect({ path, encoding: "hex" });
    if (scenario === "literal-replacement")
      expect(result).toMatchObject({
        ok: false,
        error: { failure: { kind: "malformed", detail: "valid �" } },
      });
    if (scenario === "success") {
      if (!result.ok) throw result.error;
      expect(result.value.result).toMatchObject({
        artifact: { path, encoding: "hex", bytes: 13 },
        bytecode: { hex: "60006000f3", bytes: 5 },
        diagnostics: { stderr: "upstream warning" },
      });
      expect(result.value.rawResult).toEqual({ functions: [] });
    } else
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag:
            scenario === "malformed" || scenario === "literal-replacement"
              ? "AnalysisTargetFailureError"
              : scenario === "unsupported"
                ? "AnalysisTargetFailureError"
                : scenario === "output-limit"
                  ? "AnalysisResourceConstraintError"
                  : "AnalysisOutputError",
        },
      });
    if (!result.ok)
      expect(projectAnalysisError(result.error)).toMatchObject({
        details: {
          captured_output: {
            stdout: "",
            stderr: "upstream warning",
            truncated: false,
          },
        },
      });
    expect(await readFile(path, "utf8")).toBe("0x60006000f3\n");
    await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost)(
  "retains raw metadata and ordered duplicate selector inferences after worker admission",
  async () => {
    const { path } = await fixture();
    const raw = {
      metadata: {
        bytecodeOffset: 1,
        cborLength: 2,
        entries: [
          {
            key: "reported",
            value: { type: "integer", value: 9007199254740992 },
          },
        ],
      },
      functions: [
        { selector: "aabbccdd", bytecodeOffset: 1, dispatch: "abi" },
        {
          selector: "aabbccdd",
          bytecodeOffset: 2,
          dispatch: "fallback",
          arguments: "uint256",
          stateMutability: "view",
        },
      ],
    };
    let ownedRoot = "";
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        ownedRoot = spawn.cwd ?? "";
        const requestPath = spawn.arguments.at(-1);
        if (requestPath === undefined) throw new Error("request missing");
        const request = evmWorkerRequestSchema.parse(
          JSON.parse(await readFile(requestPath, "utf8")),
        );
        const bytes = Buffer.from("60006000f3", "hex");
        await writeFile(
          request.reply_path,
          JSON.stringify({
            ok: true,
            version: EVMOLE_VERSION,
            bytecode: {
              sha256: createHash("sha256").update(bytes).digest("hex"),
              bytes: bytes.length,
              hex: bytes.toString("hex"),
            },
            raw,
          }),
        );
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", 'process.stderr.write("upstream warning")'],
        });
      }),
    );
    onTestFinished(() => provider.close());
    const result = await provider.inspect({ path, encoding: "hex" });
    if (!result.ok) throw result.error;
    const report = evmInterfaceSchema.parse(result.value.result);
    expect(report.functions).toEqual([
      {
        selector: "0xaabbccdd",
        bytecode_offset: 1,
        dispatch: "abi",
        inferred_arguments: null,
        inferred_state_mutability: null,
      },
      {
        selector: "0xaabbccdd",
        bytecode_offset: 2,
        dispatch: "fallback",
        inferred_arguments: "uint256",
        inferred_state_mutability: "view",
      },
    ]);
    expect(result.value.rawResult).toEqual(raw);
    expect(report.diagnostics).toEqual({
      stdout: "",
      stderr: "upstream warning",
      truncated: false,
    });
    expect(await readFile(path, "utf8")).toBe("0x60006000f3\n");
    await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost).each(["cancelled", "output-limit", "process"])(
  "preserves lifecycle failure and independently releases an acquired worker: %s",
  async (scenario) => {
    const { path } = await fixture();
    const controller = new AbortController();
    let pid: number | undefined;
    let ownedRoot = "";
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        ownedRoot = spawn.cwd ?? "";
        const launched = await spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: [
            "-e",
            scenario === "cancelled"
              ? 'process.stdout.write("ready\\n");setInterval(()=>undefined,1000)'
              : scenario === "output-limit"
                ? 'process.stdout.write("x".repeat(1048577))'
                : 'process.stderr.write("worker failed");process.exit(7)',
          ],
        });
        pid = launched.process.pid;
        if (scenario === "cancelled") {
          await waitForProviderProcessReady(launched.process);
          setImmediate(() => controller.abort());
        }
        return launched;
      }),
    );
    expect(
      await provider.inspect(
        { path, encoding: "hex" },
        { signal: controller.signal },
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag:
          scenario === "cancelled"
            ? "AnalysisCancelledError"
            : scenario === "output-limit"
              ? "AnalysisResourceConstraintError"
              : "ProviderAdapterError",
      },
    });
    if (pid === undefined) throw new Error("worker not acquired");
    const acquiredPid = pid;
    expect(await processHasStopped(acquiredPid)).toBe(true);
    await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost)(
  "distinguishes unavailable limiter, absent carrier and prelaunch cancellation",
  async () => {
    const { path } = await fixture();
    expect(
      await new EvmoleInterfaceProvider({
        REA_EVM_PRLIMIT_COMMAND: path + ".absent",
      }).inspect({ path, encoding: "hex" }),
    ).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCapabilityUnavailableError" },
    });
    expect(
      await new EvmoleInterfaceProvider({}).inspect({
        path: path + ".absent",
        encoding: "raw",
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
    const controller = new AbortController();
    controller.abort();
    expect(
      await new EvmoleInterfaceProvider({}).inspect(
        { path, encoding: "raw" },
        { signal: controller.signal },
      ),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
  },
);
it.runIf(!unsupportedHost)(
  "classifies selected carrier path-resolution errnos as invalid input",
  async () => {
    const { root } = await fixture();
    const loop = join(root, "loop");
    await symlink("loop", loop);
    const cases = [
      { code: "ELOOP", path: join(loop, "carrier.bin") },
      { code: "ENAMETOOLONG", path: join(root, "x".repeat(256)) },
    ] as const;
    const service = new EvmInterfaceService(new EvmoleInterfaceProvider({}));
    try {
      for (const { code, path } of cases) {
        const result = await service.inspect({ path, encoding: "raw" });
        if (result.ok) throw new Error(`Expected ${code} path failure`);
        expect(result.error._tag).toBe("AnalysisInputError");
        expect(projectAnalysisError(result.error)).toMatchObject({
          code: "invalid_request",
          details: {
            issues: [
              {
                path: ["path"],
                reason: "invalid_value",
                message: expect.stringContaining(code),
              },
            ],
          },
        });
      }
    } finally {
      await service.close();
    }
  },
);

it.runIf(!unsupportedHost)(
  "preserves actual snapshot-write cancellation and root cleanup",
  async () => {
    const { path } = await fixture();
    const controller = new AbortController();
    let ownedRoot = "";
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(() => {
        throw new Error("must not launch worker");
      }),
      async () => {
        const root = await PrivateRuntimeRoot.create({
          prefix: "rea-evm-cancel-",
        });
        ownedRoot = root.path;
        controller.abort();
        return root;
      },
    );
    expect(
      await provider.inspect(
        { path, encoding: "hex" },
        { signal: controller.signal },
      ),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
    await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost)(
  "reports private storage denial without claiming selected carrier read denial",
  async () => {
    const { path } = await fixture();
    const provider = new EvmoleInterfaceProvider({}, undefined, () =>
      Promise.reject(
        Object.assign(new Error("private root denied"), { code: "EACCES" }),
      ),
    );
    expect(await provider.inspect({ path, encoding: "hex" })).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        diagnostics: { phase: "worker", reason: "private root denied" },
      },
    });
  },
);

it.runIf(!unsupportedHost)(
  "retains original format failure when owned-root cleanup fails",
  async () => {
    const { path, root } = await fixture();
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        const requestPath = spawn.arguments.at(-1);
        if (requestPath === undefined) throw new Error("request missing");
        const request = evmWorkerRequestSchema.parse(
          JSON.parse(await readFile(requestPath, "utf8")),
        );
        await writeFile(
          request.reply_path,
          JSON.stringify({
            ok: false,
            reason: "malformed",
            message: "Odd selected hex.",
          }),
        );
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", "process.exit(0)"],
        });
      }),
      () =>
        Promise.resolve({
          path: root,
          close: () => Promise.reject(new Error("root cleanup failed")),
        }),
    );
    expect(await provider.inspect({ path, encoding: "hex" })).toMatchObject({
      ok: false,
      error: {
        cleanupIncomplete: true,
        cleanupResources: [root],
        diagnostics: {
          reason: "root cleanup failed",
          previous_error: { category: "unsupported_target" },
        },
      },
    });
  },
);

it
  .runIf(!unsupportedHost)
  .each([
    "success",
    "late-cancellation",
    "cleanup-failure",
    "cancelled-cleanup-failure",
  ])(
  "retains captured warnings after a successful worker: %s",
  async (scenario) => {
    const { path } = await fixture();
    const source = await readFile(path);
    const controller = new AbortController();
    const reason = { requested: "stop during root removal" };
    let denyClose =
      scenario === "cleanup-failure" ||
      scenario === "cancelled-cleanup-failure";
    let ownedRoot = "";
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        const requestPath = spawn.arguments.at(-1);
        if (requestPath === undefined) throw new Error("request missing");
        const request = evmWorkerRequestSchema.parse(
          JSON.parse(await readFile(requestPath, "utf8")),
        );
        await writeFile(request.reply_path, emptyEvmoleReplyJson());
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", 'process.stderr.write("upstream warning")'],
        });
      }),
      async () => {
        const root = await PrivateRuntimeRoot.create({
          prefix: "rea-evm-late-",
        });
        ownedRoot = root.path;
        return {
          path: root.path,
          close: async () => {
            await root.close();
            if (
              scenario === "late-cancellation" ||
              scenario === "cancelled-cleanup-failure"
            )
              controller.abort(reason);
            if (denyClose) throw new Error("reported cleanup failure");
          },
        };
      },
    );
    onTestFinished(async () => {
      denyClose = false;
      await provider.close();
    });
    const result = await provider.inspect(
      { path, encoding: "hex" },
      { signal: controller.signal },
    );
    if (scenario === "success") {
      expect(result.ok).toBe(true);
      await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    if (result.ok) throw new Error("Expected lifecycle failure");
    const output = { stdout: "", stderr: "upstream warning", truncated: false };
    expect(projectAnalysisError(result.error)).toMatchObject({
      category:
        scenario === "late-cancellation" ||
        scenario === "cancelled-cleanup-failure"
          ? "cancelled"
          : "execution_failure",
      details:
        scenario === "late-cancellation"
          ? { captured_output: output }
          : { diagnostics: { captured_output: output } },
    });
    const evidence = parseEvidence(result.error.partialObservation);
    expect(evidence.subject?.local_path).toBe(path);
    expect(fileIdentity(evidence.subject).sha256).toBe(
      createHash("sha256").update(source).digest("hex"),
    );
    expect(Buffer.compare(await readFile(path), source)).toBe(0);
    expect(evidence).toMatchObject({
      operation: "inspect_evm_interface",
      parameters: { path, encoding: "hex" },
      provider: { id: "evmole-interface" },
      raw_result: { functions: [] },
      normalized_result: {
        artifact: { path, encoding: "hex" },
        bytecode: { hex: "60006000f3", bytes: 5 },
        diagnostics: output,
      },
    });
    expect(evidence.limitations.length).toBeGreaterThan(0);
    if (scenario === "late-cancellation")
      expect(result.error.cause).toBe(reason);
    else expect(result.error.cleanupIncomplete).toBe(true);
    if (scenario === "cancelled-cleanup-failure") {
      expect(result.error.diagnostics?.["reason"]).toBe(
        "reported cleanup failure",
      );
      expect(result.error.cleanupPrimary?.cause).toBe(reason);
      denyClose = false;
      await provider.close();
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(projectAnalysisError(result.error).category).toBe("cancelled");
      expect(result.error.cleanupPrimary?.cause).toBe(reason);
    }
    const forwarded = await new EvmInterfaceService({
      inspect: async () => result,
    }).inspect({ path, encoding: "hex" });
    expect(forwarded).toBe(result);
    await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(!unsupportedHost).each(["directory", "missing-interpreter"])(
  "identifies configured limiter constraints without blaming the carrier: %s",
  async (scenario) => {
    const { path, root } = await fixture();
    const limiter =
      scenario === "directory" ? root : join(root, "broken-limiter");
    if (scenario === "missing-interpreter")
      await writeFile(limiter, "#!/rea-missing-limiter-interpreter\n", {
        mode: 0o700,
      });
    let ownedRoot: string | undefined;
    const provider = new EvmoleInterfaceProvider(
      { REA_EVM_PRLIMIT_COMMAND: limiter },
      undefined,
      async () => {
        const runtime = await PrivateRuntimeRoot.create({
          prefix: "rea-evm-limiter-",
        });
        ownedRoot = runtime.path;
        return runtime;
      },
    );
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected unavailable limiter");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "capability_unavailable",
      category: "unsupported_provider",
      details: { provider_id: "evmole-interface" },
    });
    if (scenario === "directory")
      expect(result.error).toMatchObject({
        reason: expect.stringContaining("absolute executable regular file"),
        diagnostics: {
          limiter_path: limiter,
          code: "prlimit_not_file",
        },
      });
    else
      expect(result.error).toMatchObject({
        diagnostics: {
          configuration_key: "REA_EVM_PRLIMIT_COMMAND",
          configured: limiter,
        },
      });
    if (ownedRoot !== undefined)
      await expect(access(ownedRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path, "utf8")).toBe("0x60006000f3\n");
  },
);

it
  .runIf(!unsupportedHost)
  .each([
    "valid",
    "valid-diagnostic",
    "outside-diagnostic",
    "mismatched-diagnostic",
    "missing",
    "wrong",
    "invalid-omission",
    "rows-and-omission",
  ])(
  "binds compiler failures and omission evidence to their carrier: %s",
  async (scenario) => {
    const { path } = await fixture();
    await writeFile(path, '{"errors":[{}]}');
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        const request = evmWorkerRequestSchema.parse(
          JSON.parse(await readFile(spawn.arguments.at(-1)!, "utf8")),
        );
        const snapshot = await readFile(request.snapshot_path);
        const start =
          scenario === "outside-diagnostic"
            ? snapshot.length + 1
            : scenario === "mismatched-diagnostic"
              ? snapshot.toString().indexOf('":[') + 1
              : snapshot.toString().indexOf("{}");
        const digest = createHash("sha256").update(snapshot).digest("hex");
        await writeFile(
          request.reply_path,
          JSON.stringify({
            ok: false,
            reason:
              scenario === "rows-and-omission" ? "output-limit" : "selection",
            message: "Selected contract is absent",
            ...(scenario === "missing"
              ? {}
              : {
                  carrier_sha256:
                    scenario === "wrong" ? "a".repeat(64) : digest,
                }),
            ...(["invalid-omission", "rows-and-omission"].includes(scenario)
              ? { compiler_diagnostics_omitted: "reply-budget" }
              : {}),
            ...([
              "valid-diagnostic",
              "outside-diagnostic",
              "mismatched-diagnostic",
            ].includes(scenario)
              ? {
                  compiler_diagnostics: [
                    {
                      raw_json: "{}",
                      json_pointer: "/errors/0",
                      severity: null,
                      source_range: {
                        start,
                        end: start + 2,
                        unit: "utf16-code-unit",
                      },
                    },
                  ],
                }
              : {}),
            ...(scenario === "rows-and-omission"
              ? { compiler_diagnostics: [] }
              : {}),
          }),
        );
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", ""],
        });
      }),
    );
    const result = await provider.inspect({
      path,
      encoding: "solc-json",
      compiler_selection: {
        source_unit: "a.sol",
        contract_name: "C",
        bytecode_kind: "creation",
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected compiler failure");
    expect(result.error._tag).toBe(
      scenario.startsWith("valid")
        ? "AnalysisInputError"
        : "AnalysisOutputError",
    );
    if (scenario.startsWith("valid")) {
      const projected = projectAnalysisError(result.error);
      expect(projected.recovery).toBeUndefined();
      expect(projected.remediation.action).toContain(
        "exact source-unit and contract keys",
      );
    }
  },
);

it.runIf(!unsupportedHost)(
  "refuses compiler identities above the selected input budget before worker effects",
  async () => {
    const { path } = await fixture();
    let spawned = false;
    const provider = new EvmoleInterfaceProvider({}, async () => {
      spawned = true;
      throw new Error("Worker must not start for an oversized selection");
    });
    const result = await provider.inspect({
      path,
      encoding: "solc-json",
      compiler_selection: {
        source_unit: "a".repeat(64),
        contract_name: "C",
        bytecode_kind: "creation",
      },
      producer_limits: { input_bytes: 32 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected identity budget refusal");
    expect(result.error._tag).toBe("AnalysisInputError");
    expect(result.error).toMatchObject({
      issues: [
        {
          path: ["encoding"],
          reason: "out_of_range",
          maximum: 32,
          observed: 65,
        },
      ],
    });
    expect(projectAnalysisError(result.error).remediation.action).toContain(
      "producer_limits.input_bytes",
    );
    expect(spawned).toBe(false);
  },
);

it.runIf(!unsupportedHost)(
  "writes an admitted large compiler selection within the worker request ceiling",
  async () => {
    const { path } = await fixture();
    const sourceUnit = "\u0001".repeat(70 * 1024);
    let requestBytes = 0;
    const provider = new EvmoleInterfaceProvider(
      {},
      answeringLimiterProbes(async (spawn) => {
        const requestPath = spawn.arguments.at(-1) ?? "";
        requestBytes = (await readFile(requestPath)).byteLength;
        return spawnOwnedProviderProcess({
          ...spawn,
          command: process.execPath,
          arguments: ["-e", ""],
        });
      }),
    );
    await provider.inspect({
      path,
      encoding: "solc-json",
      compiler_selection: {
        source_unit: sourceUnit,
        contract_name: "C",
        bytecode_kind: "creation",
      },
    });
    expect(requestBytes).toBeGreaterThan(64 * 1024);
    expect(requestBytes).toBeLessThanOrEqual(MAX_EVM_WORKER_REQUEST_BYTES);
  },
);

it.runIf(!unsupportedHost).each([
  {
    name: "default limit",
    encoding: "solc-json",
    inputLimit: undefined,
    carrierBytes: SOLC_JSON_LIMITS.inputBytes + 1,
    fixed: true,
  },
  {
    name: "raised limit",
    encoding: "solc-json",
    inputLimit: SOLC_JSON_LIMITS.inputBytes * 4,
    carrierBytes: SOLC_JSON_LIMITS.inputBytes + 1,
    fixed: true,
  },
  {
    name: "smaller limit with an oversized compiler carrier",
    encoding: "solc-json",
    inputLimit: 128,
    carrierBytes: SOLC_JSON_LIMITS.inputBytes + 1,
    fixed: true,
  },
  {
    name: "smaller limit with a carrier within the compiler ceiling",
    encoding: "solc-json",
    inputLimit: 128,
    carrierBytes: SOLC_JSON_LIMITS.inputBytes,
    fixed: false,
  },
  {
    name: "raw carrier",
    encoding: "raw",
    inputLimit: undefined,
    carrierBytes: SOLC_JSON_LIMITS.inputBytes + 1,
    fixed: false,
  },
] as const)(
  "reports the effective input limit for $name before starting a worker",
  async ({ encoding, inputLimit, carrierBytes, fixed }) => {
    const { path } = await fixture();
    await writeFile(path, " ".repeat(carrierBytes));
    let spawned = false;
    const provider = new EvmoleInterfaceProvider({}, async () => {
      spawned = true;
      throw new Error("Worker must not start for an oversized carrier");
    });
    const result = await provider.inspect({
      path,
      encoding,
      ...(encoding === "solc-json"
        ? {
            compiler_selection: {
              source_unit: "a.sol",
              contract_name: "C",
              bytecode_kind: "creation",
            },
          }
        : {}),
      ...(inputLimit === undefined
        ? {}
        : { producer_limits: { input_bytes: inputLimit } }),
    });
    if (result.ok) throw new Error("Expected a carrier size refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      category: "resource_constraint",
      retryable: false,
    });
    expect(projected.remediation.action).toContain(
      fixed ? "no runtime override" : "Increase producer_limits.input_bytes",
    );
    expect(spawned).toBe(false);
  },
);

it.runIf(!unsupportedHost)(
  "refuses a limiter that is not util-linux prlimit before the worker runs",
  async () => {
    const { path, root } = await fixture();
    const limiter = join(root, "prlimit");
    await writeFile(limiter, '#!/bin/sh\necho "prlimit 1.0"\n', {
      mode: 0o700,
    });
    const launches: string[][] = [];
    const provider = new EvmoleInterfaceProvider(
      { REA_EVM_PRLIMIT_COMMAND: limiter },
      async (spawn) => {
        launches.push([...spawn.arguments]);
        return spawnOwnedProviderProcess(spawn);
      },
    );
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected limiter refusal");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      diagnostics: {
        configuration_key: "REA_EVM_PRLIMIT_COMMAND",
        configured: limiter,
      },
    });
    expect(launches).toEqual([["--version"]]);
  },
);

it.runIf(!unsupportedHost)(
  "reports a limiter selection changed during admission before launching the worker",
  async () => {
    const { path, root } = await fixture();
    const limiter = join(root, "prlimit");
    const replacement = join(root, "prlimit-next");
    const updated = join(root, "updated-prlimit");
    await symlink(process.execPath, limiter);
    await writeFile(updated, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await symlink(updated, replacement);
    let launchedWorker = false;
    const launcher = answeringLimiterProbes(() => {
      launchedWorker = true;
      throw new Error("Unexpected EVM worker launch");
    });
    const provider = new EvmoleInterfaceProvider(
      { REA_EVM_PRLIMIT_COMMAND: limiter },
      async (spawn) => {
        if (spawn.arguments[0] === "--help") await rename(replacement, limiter);
        return launcher(spawn);
      },
    );
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected a changed limiter refusal");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "artifact_changed",
      details: { path: limiter },
    });
    expect(launchedWorker).toBe(false);
  },
);

it.runIf(!unsupportedHost).each([
  ["EAGAIN", "processes"],
  ["ENOMEM", "memory"],
  ["EMFILE", "file-descriptors"],
])(
  "reports %s during a limiter probe as retryable host capacity",
  async (code, exhaustedResource) => {
    const { path } = await fixture();
    const launches: string[][] = [];
    const provider = new EvmoleInterfaceProvider({}, (spawn) => {
      launches.push([...spawn.arguments]);
      throw Object.assign(new Error("Fixture host capacity unavailable"), {
        code,
        syscall: "spawn",
      });
    });
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected host capacity refusal");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "resource_constraint",
      retryable: true,
      details: {
        resource: "capacity",
        reported_limits: {
          spawn_error: code,
          exhausted_resource: exhaustedResource,
        },
      },
    });
    expect(launches).toEqual([["--version"]]);
  },
);

it.runIf(!unsupportedHost).each(["stdout", "stderr"] as const)(
  "refuses unreadable limiter help %s before launching the worker",
  async (stream) => {
    const { path } = await fixture();
    const launches: string[][] = [];
    const launcher = answeringLimiterProbes(() => {
      throw new Error("Unexpected EVM worker launch");
    });
    const provider = new EvmoleInterfaceProvider({}, (spawn) => {
      launches.push([...spawn.arguments]);
      if (spawn.arguments[0] !== "--help") return launcher(spawn);
      return spawnOwnedProviderProcess({
        ...spawn,
        command: process.execPath,
        expectedCommand: process.execPath,
        arguments: [
          "-e",
          `process.stdout.write("--as --fsize --cpu --core\\n"); process.${stream}.write(Buffer.from([255]));`,
        ],
      });
    });
    const result = await provider.inspect({ path, encoding: "hex" });
    if (result.ok) throw new Error("Expected unreadable help refusal");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "capability_unavailable",
      message: expect.stringContaining("unreadable help output"),
      details: {
        diagnostics: { invalid_utf8_streams: [stream] },
        captured_output: { [stream]: expect.stringContaining("\ufffd") },
      },
    });
    expect(launches).toEqual([["--version"], ["--help"]]);
  },
);
