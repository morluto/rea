import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  symlink,
  lstat,
  realpath,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { expect } from "vitest";
import { UNKNOWN_CONTRACT_EXAMPLES } from "../../../src/contracts/unknownContractExamples.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";
import {
  CPU,
  machoImage,
} from "../../../src/artifacts/apple/MachoImage.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { waitForExit } from "../../support/process/processFixture.js";

const record = {
  id: "record",
  tool: "record_unknown",
  arguments: UNKNOWN_CONTRACT_EXAMPLES.record_unknown,
};
const list = { id: "list", tool: "list_unknowns", arguments: {} };
const lines = (output: string) =>
  output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

cliTest(
  "retains typed tool failures and prevents file-ID or implicit-open collisions",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-preflight-");
    const failed = await cli.run({
      arguments: ["batch", "-", "--continue"],
      input: JSON.stringify([
        {
          id: "missing",
          tool: "inspect_pe_resources",
          arguments: { path: join(root, "missing.exe") },
        },
        list,
      ]),
    });
    expect(failed.exitCode).toBe(1);
    const responses = lines(failed.stdout);
    expect(responses).toHaveLength(2);
    expect(JSON.parse(responses[0].result.content[0].text)).toMatchObject({
      error: {
        code: "invalid_request",
        category: "invalid_input",
        details: { operation: "inspect_pe_resources" },
      },
    });
    for (const calls of [
      [
        { ...list, id: "A" },
        { ...list, id: "a" },
      ],
      [
        { ...list, id: 1 },
        { ...list, id: "1" },
      ],
    ]) {
      const collision = await cli.run({
        arguments: ["batch", "-", "--out", join(root, "out")],
        input: JSON.stringify(calls),
      });
      expect(collision.exitCode).toBe(1);
      expect(await readdir(root)).toEqual([]);
    }
    const implicit = await cli.run({
      arguments: ["batch", "-", "--target", join(root, "absent.exe")],
      input: JSON.stringify([{ ...list, id: "batch-open" }]),
    });
    expect(implicit.exitCode).toBe(1);
    expect(lines(implicit.stdout)[0].error.message).toContain(
      "IDs must be unique",
    );
  },
);

cliTest(
  "validates the batch inputs before dispatching individual tool calls",
  async ({ cli }) => {
    for (const [path, values] of [
      ["calls", [""]],
      ["target", ["-", "--target", ""]],
      ["out", ["-", "--out", ""]],
      ["snapshot", ["-", "--snapshot", ""]],
      ["provider", ["-", "--provider", ""]],
      ["timeoutMs", ["-", "--timeout-ms", "0"]],
      ["timeoutMs", ["-", "--timeout-ms", "0x10"]],
      ["timeoutMs", ["-", "--timeout-ms", "1e3"]],
      ["timeoutMs", ["-", "--timeout-ms", "2147483648"]],
    ] as const) {
      const failure = await cli.run({
        arguments: ["--format", "jsonl", "batch", ...values],
        input: "not JSON",
      });
      expect(failure.exitCode).toBe(1);
      expect(failure.json).toMatchObject({
        type: "error",
        result: {
          code: "VALIDATION_ERROR",
          fieldErrors: expect.arrayContaining([
            expect.objectContaining({ path }),
          ]),
        },
      });
    }
    const valid = await cli.run({
      arguments: [
        "batch",
        "-",
        "--timeout-ms",
        "2147483647",
        "--provider",
        "auto",
      ],
      input: JSON.stringify([list]),
    });
    expect(valid.exitCode).toBe(0);
    expect(lines(valid.stdout)).toMatchObject([
      { id: list.id, tool: list.tool, status: "ok" },
    ]);
  },
);

cliTest.for([
  ["default output", []],
  ["--jsonl", ["--jsonl"]],
  ["--format jsonl", ["--format", "jsonl"]],
] as const)(
  "writes one JSONL error for invalid batch arguments with %s",
  async ([_name, flags], { cli }) => {
    const failure = await cli.run({
      arguments: ["batch", "-", "--timeout-ms", "0", ...flags],
      input: "not JSON",
    });
    expect(failure.exitCode).toBe(1);
    expect(lines(failure.stdout)).toMatchObject([
      {
        $rea: "jsonl/v1",
        type: "error",
        ok: false,
        result: {
          code: "VALIDATION_ERROR",
          fieldErrors: [{ path: "timeoutMs" }],
        },
      },
    ]);
  },
);

cliTest(
  "rejects incompatible global output controls before reading stdin",
  async ({ cli }) => {
    for (const controls of [
      ["--json"],
      ["--filter-output", "result"],
      ["--token-count"],
      ["--full-output"],
      ["--format", "jsonl", "--filter-output", "result"],
    ]) {
      for (const arguments_ of [
        ["batch", "-", ...controls],
        [...controls, "batch", "-"],
      ]) {
        const result = await cli.run({
          arguments: arguments_,
          input: "not JSON",
        });
        expect(result.exitCode).toBe(1);
        const failure = {
          ok: false,
          error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" },
        };
        expect(result.json).toMatchObject(
          controls.includes("jsonl")
            ? { $rea: "jsonl/v1", type: "error", result: failure }
            : failure,
        );
        expect(lines(result.stdout)).toHaveLength(1);
      }
    }
  },
);

cliTest(
  "preflights snapshot collisions and retains typed filesystem setup errors",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-destinations-");
    const existing = join(root, "existing.json");
    await writeFile(existing, "caller owned");
    for (const options of [
      ["--snapshot", existing],
      [
        "--out",
        join(root, "out"),
        "--snapshot",
        join(root, "out", "list.json"),
      ],
      [
        "--out",
        join(root, "out"),
        "--snapshot",
        join(root, "out", "list.json", "snapshot"),
      ],
      ["--out", join(root, "out", "nested"), "--snapshot", join(root, "out")],
      ["--out", existing],
      ["--out", join(existing, "nested")],
    ]) {
      const result = await cli.run({
        arguments: ["batch", "-", ...options],
        input: JSON.stringify([list]),
      });
      expect(result.exitCode).toBe(1);
      expect(lines(result.stdout)).toHaveLength(1);
      expect(lines(result.stdout)[0]).toMatchObject({
        id: null,
        tool: "batch",
        status: "error",
      });
      expect(await readdir(root)).toEqual(["existing.json"]);
      expect(await readFile(existing, "utf8")).toBe("caller owned");
    }
  },
);

cliTest.runIf(process.platform !== "win32")(
  "cancels an actual blocked stdout pipe and completes session cleanup",
  async ({ processes }) => {
    const runner = `
    import { createCli } from ${JSON.stringify(new URL("../../../dist/cli.js", import.meta.url).href)};
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (_part, callback) => {
      const writable = write("x".repeat(4 * 1024 * 1024), callback);
      if (!writable) process.stderr.write("OUTPUT_BLOCKED\\n");
      return writable;
    };
    await createCli({}).serve(["batch", "-"], { exit: code => {
      process.stderr.write("BATCH_CLEANUP_COMPLETED\\n");
      process.exit(code);
    } });
  `;
    const child = processes.spawn(
      process.execPath,
      ["--input-type=module", "-e", runner],
      { env: { PATH: process.env.PATH } },
    );
    let stderr = "";
    child.stderr.on("data", (bytes: Buffer) => {
      stderr += bytes.toString();
    });
    const closed = once(child, "close");
    child.stdin.end(JSON.stringify([list]));
    await once(child.stderr, "data");
    expect(stderr).toContain("OUTPUT_BLOCKED");
    child.kill("SIGTERM");
    try {
      expect(await waitForExit(child, 10_000)).toBe(true);
    } finally {
      child.stdout.destroy();
    }
    await closed;
    expect(child.exitCode).toBe(143);
    expect(stderr).toContain("BATCH_CLEANUP_COMPLETED");
  },
);

cliTest(
  "rejects dense stdin before heap exhaustion using canonical parser admission",
  async ({ processes }) => {
    const child = processes.spawn(
      process.execPath,
      [
        "--max-old-space-size=192",
        "--max-semi-space-size=8",
        "scripts/rea.mjs",
        "batch",
        "-",
      ],
      { env: { PATH: process.env.PATH } },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (bytes: Buffer) => stdout.push(bytes));
    child.stderr.on("data", (bytes: Buffer) => stderr.push(bytes));
    child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
      if (cause.code !== "EPIPE") throw cause;
    });
    const closed = once(child, "close");
    child.stdin.end(
      JSON.stringify(
        Array.from({ length: 35000 }, (_, id) => ({ ...list, id })),
      ),
    );
    await closed;
    expect(child.exitCode, Buffer.concat(stderr).toString()).toBe(1);
    expect(lines(Buffer.concat(stdout).toString())[0]).toMatchObject({
      id: null,
      error: { category: "resource_constraint" },
    });
    expect(Buffer.concat(stderr).toString()).not.toContain(
      "heap out of memory",
    );
  },
);

cliTest(
  "preserves caller order and session records for file and stdin input",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-session-");
    const path = join(root, "calls.json");
    const text = JSON.stringify([record, list]);
    await writeFile(path, text);
    for (const arguments_ of [
      ["batch", path],
      ["batch", "-", "--jsonl"],
      ["--format", "jsonl", "batch", "-"],
    ]) {
      const result = await cli.run({ arguments: arguments_, input: text });
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const responses = lines(result.stdout);
      expect(responses.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: "record", status: "ok" },
        { id: "list", status: "ok" },
      ]);
      expect(responses[1].result.result).toMatchObject({
        total: 1,
      });
      expect(responses.every(({ duration_ms }) => duration_ms >= 0)).toBe(true);
    }
  },
);

cliTest(
  "retains exact tool error documents and distinguishes stop from continue",
  async ({ cli }) => {
    const bad = { id: "bad", tool: "record_unknown", arguments: {} };
    const calls = JSON.stringify([record, bad, list]);
    for (const policy of [[], ["--stop-on-error"], ["--continue"]]) {
      const result = await cli.run({
        arguments: ["batch", "-", ...policy],
        input: calls,
      });
      expect(result.exitCode).toBe(1);
      const responses = lines(result.stdout);
      expect(responses.map(({ id }) => id)).toEqual(
        policy.includes("--continue")
          ? ["record", "bad", "list"]
          : ["record", "bad"],
      );
      expect(responses[1]).toMatchObject({
        status: "error",
        result: { isError: true },
      });
      expect(JSON.parse(responses[1].result.content[0].text)).toMatchObject({
        error: {
          code: "invalid_request",
          details: { operation: "record_unknown" },
        },
      });
    }
  },
);

cliTest(
  "continues after a protocol-level unknown tool failure",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: ["batch", "-", "--continue"],
      input: JSON.stringify([
        { id: 1, tool: "no_such_tool", arguments: {} },
        list,
      ]),
    });
    expect(result.exitCode).toBe(1);
    const responses = lines(result.stdout);
    expect(responses).toHaveLength(2);
    expect(responses[0].status).toBe("error");
    expect(responses[1].status).toBe("ok");
  },
);

cliTest(
  "writes individual complete results exclusively and preflights existing files",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-output-");
    const output = join(root, "results");
    const calls = JSON.stringify([record, list]);
    const result = await cli.run({
      arguments: ["batch", "-", "--out", output],
      input: calls,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect((await readdir(output)).sort()).toEqual([
      "list.json",
      "record.json",
    ]);
    expect(
      JSON.parse(await readFile(join(output, "list.json"), "utf8")),
    ).toMatchObject({ id: "list", status: "ok" });
    const original = await readFile(join(output, "record.json"));
    const collision = await cli.run({
      arguments: ["batch", "-", "--out", output],
      input: calls,
    });
    expect(collision.exitCode).toBe(1);
    expect(lines(collision.stdout)).toHaveLength(1);
    expect((await readFile(join(output, "record.json"))).equals(original)).toBe(
      true,
    );
  },
);

cliTest.for([
  ["invalid JSON", "[", []],
  ["duplicate IDs", JSON.stringify([record, record]), []],
  ["extra fields", JSON.stringify([{ ...list, extra: true }]), []],
  [
    "unsafe numeric ID",
    JSON.stringify([{ ...list, id: Number.MAX_SAFE_INTEGER + 1 }]),
    [],
  ],
  ["array arguments", JSON.stringify([{ ...list, arguments: [] }]), []],
  [
    "conflicting error policies",
    JSON.stringify([list]),
    ["--continue", "--stop-on-error"],
  ],
  [
    "conflicting destinations",
    JSON.stringify([list]),
    ["--jsonl", "--out", "/unused"],
  ],
] as const)(
  "rejects %s before dispatch",
  async ([_name, input, options], { cli }) => {
    const result = await cli.run({
      arguments: ["batch", "-", ...options],
      input,
    });
    expect(result.exitCode).toBe(1);
    expect(lines(result.stdout)).toHaveLength(1);
    expect(lines(result.stdout)[0]).toMatchObject({
      id: null,
      status: "error",
      error: { category: "invalid_input" },
    });
  },
);

cliTest.for(["../escape", "CON", "COM0", "lpt0.review", "x.", "A/a"])(
  "rejects nonportable output ID %s",
  async (id, { cli }) => {
    const root = await createTestTempDirectory("rea-batch-id-");
    const result = await cli.run({
      arguments: ["batch", "-", "--out", join(root, "out")],
      input: JSON.stringify([{ ...list, id }]),
    });
    expect(result.exitCode).toBe(1);
    expect(await readdir(root)).toEqual([]);
  },
);

cliTest(
  "retains offline Evidence across queries without opening a target",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-evidence-");
    const path = join(root, "owned.exe");
    await writeFile(path, peResourceFixture().bytes);
    const result = await cli.run({
      arguments: ["batch", "-"],
      input: JSON.stringify([
        { id: "pe", tool: "inspect_pe_resources", arguments: { path } },
        { id: "bundle", tool: "get_evidence_bundle", arguments: {} },
      ]),
    });
    expect(result.exitCode).toBe(0);
    const responses = lines(result.stdout);
    expect(responses[0].status).toBe("ok");
    const evidence = responses[0].result;
    expect(responses[0]._meta).toMatchObject({
      provenance: {
        untrusted_content: true,
        source: "analysis_target",
      },
    });
    expect(responses[1].result.result.records).toEqual([evidence]);
  },
);

cliTest.runIf(process.platform !== "win32")(
  "cancels a stdin wait without acquiring a session",
  async ({ processes }) => {
    const runner = `
      import { createCli } from ${JSON.stringify(new URL("../../../dist/cli.js", import.meta.url).href)};
      const iterate = process.stdin[Symbol.asyncIterator];
      process.stdin[Symbol.asyncIterator] = function () {
        process.stdout.write("BATCH_READY\\n");
        return iterate.call(this);
      };
      await createCli({}).serve(["batch", "-"], { exit: code => { process.exitCode = code; } });
    `;
    const child = processes.spawn(
      process.execPath,
      ["--input-type=module", "-e", runner],
      { env: { PATH: process.env.PATH } },
    );
    let stdout = "";
    child.stdout.on("data", (bytes: Buffer) => {
      stdout += bytes.toString();
    });
    let stderr = "";
    child.stderr.on("data", (bytes: Buffer) => {
      stderr += bytes.toString();
    });
    const closed = once(child, "close");
    await once(child.stdout, "data");
    expect(stdout).toContain("BATCH_READY\n");
    child.kill("SIGTERM");
    await closed;
    expect(child.exitCode).toBe(143);
    expect(stdout).toBe("BATCH_READY\n");
    expect(lines(stderr)[0]).toMatchObject({
      id: null,
      tool: "batch",
      status: "error",
      error: { category: "cancelled" },
    });
  },
);

cliTest(
  "shows only supported batch output controls and writes no completion envelope",
  async ({ cli }) => {
    const info = await cli.run({ arguments: ["batch", "--help"] });
    expect(info.exitCode).toBe(0);
    expect(info.stdout).toContain("--format <jsonl>");
    expect(info.stdout).not.toMatch(
      /--(?:token-count|filter-output|json\b|full-output)/u,
    );
    const empty = await cli.run({ arguments: ["batch", "-"], input: "[]" });
    expect(empty.exitCode).toBe(0);
    expect(empty.stdout).toBe("");
  },
);
cliTest.runIf(process.platform !== "win32")(
  "rejects dangling result and snapshot names before dispatch",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-links-");
    const path = join(root, "list.json");
    await symlink("absent", path);
    for (const args of [
      ["--out", root],
      ["--snapshot", path],
    ]) {
      const result = await cli.run({
        arguments: ["batch", "-", ...args],
        input: JSON.stringify([{ ...list, id: "first" }, list]),
      });
      expect(result.exitCode).toBe(1);
      expect(lines(result.stdout)).toMatchObject([
        {
          id: null,
          tool: "batch",
          status: "error",
          error: { details: { path, reason: "exists" } },
        },
      ]);
      expect(await readdir(root)).toEqual(["list.json"]);
      expect((await lstat(path)).isSymbolicLink()).toBe(true);
    }
  },
);
cliTest(
  "treats a JSON-shaped filename as a file and preserves its spelling on failure",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-names-");
    await writeFile(join(root, "42"), JSON.stringify([list]));
    const file = await cli.run({ cwd: root, arguments: ["batch", "42"] });
    expect(file.exitCode).toBe(0);
    expect(lines(file.stdout)).toMatchObject([{ id: "list", status: "ok" }]);
    const missing = await cli.run({
      cwd: root,
      arguments: ["batch", "[missing"],
    });
    expect(missing.exitCode).toBe(1);
    expect(lines(missing.stdout)).toMatchObject([
      {
        id: null,
        error: {
          details: { input_path: "[missing", input_reason: "read-failed" },
        },
      },
    ]);
  },
);

cliTest(
  "reports a retained input handle and retries the same descriptor without dispatch",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-input-close-");
    const path = join(root, "calls.json");
    const trace = join(root, "handles.jsonl");
    await writeFile(path, JSON.stringify([list]));
    const result = await cli.run({
      arguments: ["batch", path],
      freshProcess: true,
      environment: {
        HOME: root,
        REA_LOG_LEVEL: "silent",
        REA_FUSE_PROBE_INPUT: path,
        REA_FUSE_PROBE_TRACE: trace,
        REA_FUSE_PROBE_ALLOW: join(root, "allow"),
        REA_FUSE_PROBE_MODE: "deny-until-allowed",
        NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/fixtures/electron/fuseCleanupPreload.mjs")).href}`,
      },
    });
    expect(result.exitCode).toBe(1);
    expect(lines(result.stdout)).toMatchObject([
      {
        id: null,
        tool: "batch",
        status: "error",
        error: {
          code: "cleanup_incomplete",
          details: { input_path: path, resources: [path] },
        },
      },
    ]);
    const events = lines(await readFile(trace, "utf8"));
    const descriptor = events[0].descriptor;
    expect(events).toMatchObject([
      { kind: "open", path, descriptor },
      { kind: "close", descriptor, denied: true },
      { kind: "close", descriptor, denied: true },
      { kind: "close", descriptor, denied: true },
      { kind: "probe-final-release", descriptor },
    ]);
  },
);

cliTest.for([2, 3])(
  "preserves the published receipt through %i failed staging removals",
  async (failures, { cli }) => {
    const root = await realpath(
      await createTestTempDirectory("rea-batch-publish-"),
    );
    const out = join(root, "out");
    const path = join(out, "list.json");
    const result = await cli.run({
      arguments: ["batch", "-", "--out", out, "--continue"],
      input: JSON.stringify([list, { ...list, id: "later" }]),
      freshProcess: true,
      environment: {
        HOME: root,
        REA_LOG_LEVEL: "silent",
        NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/fixtures/evidencePublicationPreload.mjs")).href}`,
        REA_TEST_EVIDENCE_PUBLICATION: JSON.stringify({
          prefix: join(out, ".rea-write-"),
          marker: join(root, "observed"),
          cleanup_failures: failures,
        }),
      },
    });
    expect(result.exitCode).toBe(1);
    const written = await readFile(path);
    expect(JSON.parse(written.toString())).toMatchObject({
      id: "list",
      status: "ok",
    });
    const control = lines(result.stdout);
    expect(control).toMatchObject([
      {
        id: null,
        tool: "batch",
        status: "error",
        error: {
          code: "cleanup_incomplete",
          details: {
            operation: "write",
            reason: "io",
            published: true,
            published_path: path,
            bytes: written.length,
            resources: [expect.stringContaining(join(out, ".rea-write-"))],
            diagnostics: {
              primary_error: { details: { published_path: path } },
              cleanup_error: { code: "cleanup_incomplete" },
            },
          },
        },
      },
    ]);
    const remaining = (await readdir(out))
      .map((name) => join(out, name))
      .sort();
    expect(remaining).toEqual(
      failures === 2
        ? [path]
        : [...control[0].error.details.resources, path].sort(),
    );
  },
);

cliTest
  .skipIf(process.platform !== "darwin")
  .for(["staging", "publication"] as const)(
  "reports only published snapshots when a batch is cancelled during %s",
  async (phase, { cli }) => {
    const root = await realpath(
      await createTestTempDirectory("rea-batch-snapshot-cancel-"),
    );
    const binary = join(root, "owned.macho");
    const snapshot = join(root, "snapshot.json");
    const marker = join(root, "observed.json");
    await writeFile(binary, machoImage({ cpu: CPU.arm64, commands: [] }));
    const result = await cli.run({
      arguments: ["batch", "-", "--target", binary, "--snapshot", snapshot],
      input: JSON.stringify([
        {
          id: "dispatch",
          tool: "inspect_native_dispatch_metadata",
          arguments: {},
        },
      ]),
      freshProcess: true,
      environment: {
        HOME: root,
        REA_ANALYSIS_PROVIDER: "auto",
        HOPPER_LAUNCHER_PATH: join(root, "missing-hopper"),
        GHIDRA_INSTALL_DIR: join(root, "missing-ghidra"),
        JAVA_HOME: join(root, "missing-java"),
        REA_IDA_MCP_CONFIG: join(root, "missing-ida.json"),
        REA_KUNA_COMMAND: join(root, "missing-kuna"),
        REA_KUNA_CACHE_DIR: join(root, "missing-kuna-cache"),
        REA_LOG_LEVEL: "silent",
        NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/fixtures/evidencePublicationPreload.mjs")).href}`,
        REA_TEST_EVIDENCE_PUBLICATION: JSON.stringify({
          prefix: join(root, ".rea-write-"),
          marker,
          phase,
          signal: "SIGTERM",
          delivery: "event",
        }),
      },
    });
    expect(result.exitCode, result.stderr + result.stdout.slice(-1500)).toBe(
      143,
    );
    expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({
      phase,
      signal: "SIGTERM",
    });
    const responses = lines(result.stdout);
    expect(responses).toMatchObject([
      { id: "batch-open", status: "ok" },
      { id: "dispatch", status: "ok" },
    ]);
    if (phase === "publication") {
      expect(JSON.parse(await readFile(snapshot, "utf8"))).toMatchObject({
        evidence_bundle: {
          records: expect.arrayContaining([responses[1].result]),
        },
      });
    } else {
      await expect(readFile(snapshot)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readdir(root)).not.toContainEqual(
        expect.stringMatching(/^\.rea-write-/u),
      );
    }
    expect(lines(result.stderr)).toMatchObject([
      {
        id: null,
        tool: "batch",
        status: "error",
        error: {
          category: "cancelled",
        },
      },
    ]);
    const [failure] = lines(result.stderr);
    expect(failure.error.details.diagnostics).toMatchObject({
      batch_failed: false,
    });
    if (phase === "publication") {
      expect(failure.error.details.diagnostics).toMatchObject({
        published_path: snapshot,
      });
    } else {
      expect(failure.error).not.toHaveProperty(
        "details.diagnostics.published_path",
      );
    }
  },
);

cliTest(
  "rejects directory-form snapshot paths before creating any batch outputs",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-snapshot-directory-");
    const directory = join(root, "results");
    const endings =
      process.platform === "win32"
        ? ["/", "\\", "/.", "\\.."]
        : ["/", "/.", "/.."];
    for (const ending of endings) {
      const path = join(root, "missing") + ending;
      const result = await cli.run({
        arguments: ["batch", "-", "--out", directory, "--snapshot", path],
        input: JSON.stringify([list]),
      });
      expect(await readdir(root)).toEqual([]);
      expect(result.exitCode).toBe(1);
      expect(lines(result.stdout)).toMatchObject([
        { id: null, error: { details: { reason: "not-file", path } } },
      ]);
    }
  },
);

cliTest.runIf(process.platform !== "win32")(
  "writes through the selected parent and catches aliased snapshot destinations before dispatch",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-parents-");
    const target = join(root, "selected");
    await mkdir(join(target, "child"), { recursive: true });
    const link = join(root, "link");
    await symlink(join(target, "child"), link);
    const out = `${link}/../results`;
    const input = JSON.stringify([list]);
    const collision = await cli.run({
      arguments: [
        "batch",
        "-",
        "--out",
        out,
        "--snapshot",
        join(target, "results", "LIST.json"),
      ],
      input,
    });
    expect(collision.exitCode).toBe(1);
    expect(lines(collision.stdout)).toMatchObject([
      {
        id: null,
        tool: "batch",
        status: "error",
        error: { message: expect.stringContaining("distinct") },
      },
    ]);
    expect(await readdir(target)).toEqual(["child"]);
    expect(await readdir(root)).not.toContain("results");
    const success = await cli.run({
      arguments: ["batch", "-", "--out", out],
      input,
    });
    expect(success.exitCode).toBe(0);
    expect(success.stdout).toBe("");
    expect(
      JSON.parse(await readFile(join(target, "results", "list.json"), "utf8")),
    ).toMatchObject({ id: "list", status: "ok" });
    expect(await readdir(root)).not.toContain("results");
  },
);

cliTest(
  "refuses missing snapshot parents before the first call",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-batch-snapshot-");
    const path = join(root, "missing", "snapshot.json");
    const out = await cli.run({
      arguments: ["batch", "-", "--snapshot", path],
      input: JSON.stringify([list]),
    });
    expect(out.exitCode).toBe(1);
    expect(lines(out.stdout)).toMatchObject([
      {
        id: null,
        tool: "batch",
        status: "error",
        error: { details: { reason: "missing", path } },
      },
    ]);
    expect(await readdir(root)).toEqual([]);
  },
);
