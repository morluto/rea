import {
  chmod,
  lstat,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  ZipArtifactReader,
  SafeOutputTree,
} from "../../../src/resources/index.js";
import * as regularFile from "../../../src/filesystem/RegularFile.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { waitFor } from "../../support/testWait.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { VineflowerProvider } from "../../../src/jvm/VineflowerProvider.js";
import { jvmResultSchemas } from "../../../src/domain/jvm/jvmAnalysis.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const require = createRequire(import.meta.url);
const fixture = async (body = "") => {
  const root = await createTestTempDirectory("rea-vineflower-boundary-");
  const path = join(root, "Probe.class");
  await writeFile(path, Buffer.from("cafebabe000000340001", "hex"));
  const command = join(root, "vineflower");
  await writeFile(
    command,
    `#!${process.execPath}\nconst fs = require('node:fs'); const path = require('node:path');\nif (process.argv.includes('--help')) { console.log('=== Vineflower Decompiler 1.11.2 ==='); process.exit(0); }\nconst { ZipWriter, Uint8ArrayWriter, TextReader } = require(${JSON.stringify(require.resolve("@zip.js/zip.js"))});\nasync function writeArchive(entries) { const writer = new ZipWriter(new Uint8ArrayWriter()); for (const [name, text] of Object.entries(entries)) await writer.add(name, new TextReader(text)); fs.writeFileSync(process.argv.at(-1), await writer.close()); }\nvoid (async () => { ${body} })().catch(error => { console.error(error); process.exitCode = 1; });\n`,
    { mode: 0o700 },
  );
  await chmod(command, 0o700);
  const provider = new VineflowerProvider({
    environment: {
      ...process.env,
      REA_VINEFLOWER_COMMAND: command,
      REA_VINEFLOWER_TEST_ROOT: root,
    },
  });
  return { root, path, command, provider, output: join(root, "sources") };
};
const request = (path: string, output: string) => ({
  operation: "decompile_jvm_artifact" as const,
  input: { path, output_directory: output, classpath: [] },
});

it("reports an explicit missing executable without falling back", async () => {
  const root = await createTestTempDirectory("rea-vineflower-missing-");
  const file = join(root, "vineflower");
  await writeFile(file, "available", { mode: 0o700 });
  const environment = {
    PATH: root,
    REA_VINEFLOWER_COMMAND: join(root, "absent"),
  };
  const provider = new VineflowerProvider({ environment });
  const fromPath = new VineflowerProvider({ environment: { PATH: root } });
  environment.REA_VINEFLOWER_COMMAND = file;
  try {
    expect(await fromPath.inspectAvailability()).toMatchObject({
      status: "available",
      diagnostics: {
        command: file,
        command_source: "path",
        version_probe: "not_attempted",
      },
    });
    expect(await provider.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "executable_missing",
    });
    const result = await provider.execute({
      operation: "inspect_jvm_decompiler",
      input: {},
    });
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCapabilityUnavailableError" },
    });
    expect(
      await provider.execute(
        request(join(root, "absent.class"), join(root, "output")),
      ),
    ).toMatchObject({
      ok: false,
      error: { operation: "decompile_jvm_artifact" },
    });
  } finally {
    await Promise.all([provider.close(), fromPath.close()]);
  }
});

it("discovers the selected executable without starting a process", async () => {
  const f = await fixture();
  await writeFile(
    f.command,
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(f.root, "launched"))}, 'yes');\n`,
    { mode: 0o700 },
  );
  try {
    expect(await f.provider.inspectAvailability()).toMatchObject({
      status: "available",
      diagnostics: {
        command: f.command,
        command_source: "environment",
        version_probe: "not_attempted",
      },
    });
    await expect(lstat(join(f.root, "launched"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await f.provider.close();
  }
  expect(await f.provider.inspectAvailability()).toMatchObject({
    status: "unavailable",
    reason: "Provider is closed",
  });
});

it("preserves case-distinct archive entries until destination admission", async () => {
  const f = await fixture(
    "await writeArchive({'p/Foo.java': 'class Foo {}', 'p/foo.java': 'class foo {}'});",
  );
  const archive = join(f.root, "case.jar");
  await writeOrderedZip(archive, ["p/Foo.class", "p/foo.class"]);
  const probe = join(f.root, "case-probe");
  await writeFile(probe, "probe");
  const caseSensitive = await lstat(join(f.root, "CASE-PROBE")).then(
    () => false,
    () => true,
  );
  try {
    const result = await f.provider.execute(request(archive, f.output));
    if (caseSensitive) {
      if (!result.ok) throw result.error;
      const value = jvmResultSchemas.decompile_jvm_artifact.parse(
        result.value.result,
      );
      expect(
        value.sources.map((source) => source.relative_path).sort(),
      ).toEqual(["sources/p/Foo.java", "sources/p/foo.java"]);
    } else {
      expect(result).toMatchObject({ ok: false });
      await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    await f.provider.close();
  }
});

it("publishes verified sources and provenance from a copied input", async () => {
  const f = await fixture(
    `const target = process.argv.at(-2); const output = process.argv.at(-1); if (!process.argv.includes('--kt-enable=0') || !process.argv.includes('--include-classpath=0') || !target.endsWith('.class') || fs.readFileSync(target).readUInt32BE(0) !== 0xcafebabe) process.exit(3); fs.writeFileSync(path.join(output, 'Probe.java'), 'class Probe {}\\n');`,
  );
  const before = await readFile(f.path);
  try {
    const result = await f.provider.execute(request(f.path, f.output));
    if (!result.ok) throw result.error;
    const value = jvmResultSchemas.decompile_jvm_artifact.parse(
      result.value.result,
    );
    expect(value.client).toMatchObject({
      command: f.command,
      command_source: "environment",
      version: "1.11.2",
    });
    expect(value.sources).toHaveLength(1);
    expect(await readFile(value.sources[0]!.path, "utf8")).toBe(
      "class Probe {}\n",
    );
    expect(value.target.path).toBe(f.path);
    expect(value.source_inventory_complete).toBe(true);
    expect(value.compilation_status).toBe("not_attempted");
    expect(
      JSON.parse(await readFile(value.manifest.path, "utf8")),
    ).toMatchObject({ target: value.target, sources: value.sources });
    expect((await readFile(f.path)).equals(before)).toBe(true);
    expect(await readdir(f.root)).toEqual(
      expect.arrayContaining(["Probe.class", "vineflower", "sources"]),
    );
  } finally {
    await f.provider.close();
  }
});

it("passes two ordered immutable classpath snapshots and records their provenance", async () => {
  const f = await fixture(`
    const external = process.argv.filter(value => value.startsWith('--add-external=')).map(value => value.slice('--add-external='.length));
    fs.writeFileSync(path.join(process.env.REA_VINEFLOWER_TEST_ROOT, 'classpath.json'), JSON.stringify({
      paths: external.map(value => path.resolve(value)),
      bytes: external.map(value => [...fs.readFileSync(value)]),
    }));
    fs.writeFileSync('generated/Probe.java', 'class Probe {}');
  `);
  const dependencies = [
    join(f.root, "first.jar"),
    join(f.root, "Second.class"),
  ];
  await writeOrderedZip(dependencies[0]!, ["dependency/First.class"]);
  await writeFile(dependencies[1]!, Buffer.from("cafebabe000000340002", "hex"));
  const bytes = await Promise.all(dependencies.map((path) => readFile(path)));
  try {
    const result = await f.provider.execute({
      operation: "decompile_jvm_artifact",
      input: {
        path: f.path,
        output_directory: f.output,
        classpath: dependencies,
      },
    });
    if (!result.ok) throw result.error;
    const value = jvmResultSchemas.decompile_jvm_artifact.parse(
      result.value.result,
    );
    const observed = JSON.parse(
      await readFile(join(f.root, "classpath.json"), "utf8"),
    ) as {
      paths: string[];
      bytes: number[][];
    };
    expect(observed.bytes).toEqual(bytes.map((content) => [...content]));
    expect(
      observed.paths.map((path) => [basename(dirname(path)), basename(path)]),
    ).toEqual([
      ["inputs", "dependency-0.jar"],
      ["inputs", "dependency-1.class"],
    ]);
    expect(observed.paths).not.toEqual(dependencies);
    const identities = dependencies.map((path, index) => ({
      path,
      bytes: bytes[index]!.length,
      sha256: createHash("sha256").update(bytes[index]!).digest("hex"),
    }));
    expect(value.dependencies).toEqual(identities);
    expect(
      JSON.parse(await readFile(value.manifest.path, "utf8")),
    ).toMatchObject({
      dependencies: identities,
    });
    for (const [index, path] of dependencies.entries()) {
      expect((await readFile(path)).equals(bytes[index]!)).toBe(true);
      await expect(lstat(observed.paths[index]!)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  } finally {
    await f.provider.close();
  }
});

it("identifies the unreadable target or exact dependency before invoking the export", async () => {
  const f = await fixture("process.exit(99);");
  const missing = join(f.root, "absent.class");
  try {
    for (const [path, classpath, field] of [
      [missing, [], ["path"]],
      [f.path, [f.path, missing], ["classpath", 1]],
      [f.path, ["relative.jar"], ["classpath", 0]],
    ] as const) {
      const result = await f.provider.execute({
        operation: "decompile_jvm_artifact",
        input: { path, classpath: [...classpath], output_directory: f.output },
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisInputError",
          issues: [{ path: field, reason: "invalid_value" }],
        },
      });
      await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    await f.provider.close();
  }
});

it("refuses existing output, symlink input and malformed class headers", async () => {
  const f = await fixture("process.exit(99);");
  try {
    await writeFile(f.output, "preserve");
    expect(await f.provider.execute(request(f.path, f.output))).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError" },
    });
    expect(await readFile(f.output, "utf8")).toBe("preserve");
    const link = join(f.root, "linked.class");
    await symlink(f.path, link);
    expect(
      await f.provider.execute(request(link, join(f.root, "linked-output"))),
    ).toMatchObject({ ok: false });
    await writeFile(f.path, "not bytecode");
    expect(
      await f.provider.execute(request(f.path, join(f.root, "bad-output"))),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        failure: { kind: "unrecognized", format: "jvm-class" },
      },
    });
    await expect(lstat(join(f.root, "bad-output"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await f.provider.close();
  }
});

it("preserves process diagnostics and removes an uncommitted output", async () => {
  const f = await fixture(
    "console.error('invalid constant pool'); process.exit(7);",
  );
  try {
    const result = await f.provider.execute(request(f.path, f.output));
    expect(result).toMatchObject({
      ok: false,
      error: {
        capturedOutput: { stderr: "invalid constant pool\n", exit_code: 7 },
      },
    });
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await f.provider.close();
  }
});

it("names the diagnostic budget of a noisy decompilation and publishes sources once it is raised", async () => {
  const f = await fixture(
    "process.stdout.write('w'.repeat(8192)); fs.writeFileSync('generated/Probe.java', 'class Probe {}');",
  );
  const decompile = (diagnostic_bytes: number) => {
    const { operation, input } = request(f.path, f.output);
    return f.provider.execute({
      operation,
      input: { ...input, producer_limits: { diagnostic_bytes } },
    });
  };
  try {
    const refused = await decompile(4096);
    if (refused.ok) throw new Error("Expected a diagnostic refusal");
    const projected = projectAnalysisError(refused.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: { diagnostic_bytes: 4096 },
        limit: {
          control_kind: "parameter",
          parameter: "producer_limits.diagnostic_bytes",
          effective_value: 4096,
          unit: "bytes",
          minimum: 1,
          maximum: 67_108_864,
          default_value: 4_194_304,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          control: "producer_limits.diagnostic_bytes",
        },
      },
    });
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });

    const raised = await decompile(16_384);
    if (!raised.ok) throw raised.error;
    const value = jvmResultSchemas.decompile_jvm_artifact.parse(
      raised.value.result,
    );
    expect(value.diagnostics).toMatchObject({
      stdout: "w".repeat(8192),
      truncated: false,
    });
    expect(value.sources).toHaveLength(1);
  } finally {
    await f.provider.close();
  }
});

it("keeps the version probe on its own allowance", async () => {
  const f = await fixture();
  await writeFile(
    f.command,
    `#!${process.execPath}\nprocess.stdout.write('v'.repeat(4 * 1024 * 1024 + 1));\n`,
    { mode: 0o700 },
  );
  try {
    const { operation, input } = request(f.path, f.output);
    const refused = await f.provider.execute({
      operation,
      input: { ...input, producer_limits: { diagnostic_bytes: 67_108_864 } },
    });
    if (refused.ok) throw new Error("Expected a version-output refusal");
    const projected = projectAnalysisError(refused.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: {
        refusal: {
          kind: "fixed_ceiling",
          allowance: "The Vineflower version-output capture allowance",
          limit: 4_194_304,
        },
      },
    });
    expect(projected.details).not.toHaveProperty("limit");
  } finally {
    await f.provider.close();
  }
});

it("cancels an owned worker and rolls back output", async () => {
  const f = await fixture(
    "fs.writeFileSync(path.join(process.env.REA_VINEFLOWER_TEST_ROOT, 'worker.json'), JSON.stringify({ pid: process.pid, cwd: process.cwd() })); setInterval(() => {}, 1000);",
  );
  const controller = new AbortController();
  const running = f.provider.execute(request(f.path, f.output), {
    signal: controller.signal,
  });
  try {
    await waitFor(() => lstat(join(f.root, "worker.json")), {
      interval: 25,
    });
    controller.abort();
    expect(await running).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    const worker = JSON.parse(
      await readFile(join(f.root, "worker.json"), "utf8"),
    ) as { pid: number; cwd: string };
    expect(() => process.kill(worker.pid, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
    await expect(lstat(worker.cwd)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    controller.abort();
    await running;
    await f.provider.close();
  }
});

it.each([
  { stage: "fingerprint", index: 1, deadline: false },
  { stage: "snapshot", index: 2, deadline: true },
])(
  "preserves cancellation while opening the $stage file",
  async ({ index, deadline }) => {
    const f = await fixture("process.exit(99);");
    const controller = new AbortController();
    const reason = { stage: "file admission" };
    const timeout = deadline
      ? vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal)
      : undefined;
    const open = regularFile.openRegularFile;
    let attempts = 0;
    const spy = vi
      .spyOn(regularFile, "openRegularFile")
      .mockImplementation((path, options) => {
        const pending = open(path, options);
        if (path === f.path && ++attempts === index) controller.abort(reason);
        return pending;
      });
    try {
      const result = await f.provider.execute(
        request(f.path, f.output),
        deadline ? {} : { signal: controller.signal },
      );
      expect(attempts).toBe(index);
      expect(result).toMatchObject({
        ok: false,
        error: deadline
          ? { _tag: "AnalysisTimeoutError", timeoutMs: 600_000 }
          : { _tag: "AnalysisCancelledError" },
      });
      if (result.ok) throw new Error("Expected cancelled admission");
      if (deadline) expect(result.error.cause).toMatchObject({ cause: reason });
      else expect(result.error.cause).toBe(reason);
      await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      spy.mockRestore();
      timeout?.mockRestore();
      await f.provider.close();
    }
  },
);

it.each(["cancellation", "deadline"])(
  "rolls back output when %s occurs while commit checks are pending",
  async (reason) => {
    const f = await fixture(
      "fs.writeFileSync('generated/Probe.java', 'class Probe {}');",
    );
    const controller = new AbortController();
    const deadline =
      reason === "deadline"
        ? vi
            .spyOn(AbortSignal, "timeout")
            .mockReturnValueOnce(controller.signal)
        : undefined;
    const commit = SafeOutputTree.prototype.commit;
    const spy = vi
      .spyOn(SafeOutputTree.prototype, "commit")
      .mockImplementation(function (this: SafeOutputTree, signal) {
        const pending = commit.call(this, signal);
        controller.abort();
        return pending;
      });
    try {
      expect(
        await f.provider.execute(
          request(f.path, f.output),
          reason === "cancellation" ? { signal: controller.signal } : {},
        ),
      ).toMatchObject({
        ok: false,
        error: {
          _tag:
            reason === "cancellation"
              ? "AnalysisCancelledError"
              : "AnalysisTimeoutError",
        },
      });
      await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
      spy.mockRestore();
      deadline?.mockRestore();
      expect(await f.provider.execute(request(f.path, f.output))).toMatchObject(
        {
          ok: true,
        },
      );
    } finally {
      spy.mockRestore();
      deadline?.mockRestore();
      await f.provider.close();
    }
  },
);

it.each([
  { reason: "traversal", entries: ["../escape.class"] },
  {
    reason: "normalized prefix conflict",
    entries: ["caf\u00e9", "cafe\u0301/Probe.class"],
  },
])(
  "rejects $reason archives before running the decompiler",
  async ({ entries }) => {
    const f = await fixture(
      "fs.writeFileSync(path.join(process.env.REA_VINEFLOWER_TEST_ROOT, 'ran'), 'yes');",
    );
    const archive = join(f.root, "unsafe.jar");
    await writeOrderedZip(archive, entries);
    try {
      expect(
        await f.provider.execute(request(archive, f.output)),
      ).toMatchObject({
        ok: false,
      });
      await expect(lstat(join(f.root, "ran"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await f.provider.close();
    }
  },
);

it.each(["target", "dependency"])(
  "preserves the selected %s path and ZIP extent on a truncated archive",
  async (selection) => {
    const f = await fixture();
    const path = join(f.root, "truncated.jar");
    await writeFile(path, Buffer.from("504b0304", "hex"));
    const selected = request(selection === "target" ? path : f.path, f.output);
    try {
      const result = await f.provider.execute({
        ...selected,
        input: {
          ...selected.input,
          classpath: selection === "dependency" ? [path] : [],
        },
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisTargetFailureError",
          path,
          failure: {
            kind: "truncated",
            format: "zip",
            field: "header",
            offset: 0,
            extent: { availableBytes: 4, requiredBytes: 30 },
          },
        },
      });
      await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await f.provider.close();
    }
  },
);

it("retains the ZIP reader allowance and the required count", async () => {
  const f = await fixture();
  const path = join(f.root, "selected.jar");
  await writeOrderedZip(path, ["Probe.class", "Other.class"]);
  const limit = artifactReaderLimitFailure(
    "artifact_limits.zip.member_count",
    1,
    "count",
    2,
  );
  const entries = vi
    .spyOn(ZipArtifactReader.prototype, "entries")
    .mockImplementationOnce(() => {
      throw limit;
    });
  try {
    expect(await f.provider.execute(request(path, f.output))).toMatchObject({
      ok: false,
      error: {
        _tag: "ArtifactOperationError",
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.zip.member_count",
          effective_value: 1,
          required_value: 2,
        },
      },
    });
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    entries.mockRestore();
    await f.provider.close();
  }
});

it("routes DEX-only archives to Android and limits mixed-archive claims to JVM classes", async () => {
  const f = await fixture(
    "await writeArchive({'p/App.java': 'package p; class App {}'});",
  );
  const archive = join(f.root, "server.jar");
  try {
    await writeOrderedZip(archive, ["classes.dex", "classes2.dex"]);
    expect(await f.provider.execute(request(archive, f.output))).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        path: archive,
        failure: {
          kind: "unsupported",
          detail: expect.stringContaining("JADX"),
        },
      },
    });
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    await writeOrderedZip(archive, ["classes.dex", "p/App.class"]);
    const result = await f.provider.execute(request(archive, f.output));
    if (!result.ok) throw result.error;
    const value = jvmResultSchemas.decompile_jvm_artifact.parse(
      result.value.result,
    );
    expect(value.sources.map((source) => source.relative_path)).toEqual([
      "sources/p/App.java",
    ]);
    expect(value.limitations).toContainEqual(expect.stringContaining("JADX"));
  } finally {
    await f.provider.close();
  }
});

it("preserves archive entry paths and the selected prefix", async () => {
  const f = await fixture(
    "if (!process.argv.includes('--only=fixture/Probe')) process.exit(9); await writeArchive({'fixture/Probe.java': 'package fixture; class Probe {}'});",
  );
  const archive = join(f.root, "selected.jar");
  await writeOrderedZip(archive, [
    "fixture/Probe.class",
    "assets/cafe\u0301.txt",
  ]);
  const original = await readFile(archive);
  try {
    const result = await f.provider.execute({
      operation: "decompile_jvm_artifact",
      input: {
        path: archive,
        output_directory: f.output,
        classpath: [],
        class_prefix: "fixture/Probe",
      },
    });
    if (!result.ok) throw result.error;
    const value = jvmResultSchemas.decompile_jvm_artifact.parse(
      result.value.result,
    );
    expect(value.sources.map((source) => source.relative_path)).toEqual([
      "sources/fixture/Probe.java",
    ]);
    expect(value.class_prefix).toBe("fixture/Probe");
    expect((await readFile(archive)).equals(original)).toBe(true);
  } finally {
    await f.provider.close();
  }
});

it.each(["original", "snapshot"])(
  "refuses changed %s bytes before publication",
  async (selection) => {
    const f = await fixture(
      `const selected = ${selection === "original" ? "path.join(process.env.REA_VINEFLOWER_TEST_ROOT, 'Probe.class')" : "process.argv.at(-2)"}; fs.chmodSync(selected, 0o600); fs.appendFileSync(selected, 'changed'); console.error('fixture changed input warning'); fs.writeFileSync(path.join(process.argv.at(-1), 'Probe.java'), 'class Probe {}');`,
    );
    try {
      expect(await f.provider.execute(request(f.path, f.output))).toMatchObject(
        {
          ok: false,
          error: {
            _tag: "AnalysisArtifactChangedError",
            capturedOutput: {
              stderr: "fixture changed input warning\n",
              exit_code: 0,
            },
          },
        },
      );
      await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await f.provider.close();
    }
  },
);

it("rejects a replaced generated directory without deleting its symlink target", async () => {
  const f = await fixture(
    "fs.rmdirSync('generated'); fs.symlinkSync(process.env.REA_VINEFLOWER_TEST_ROOT, 'generated');",
  );
  const original = await readFile(f.path);
  try {
    expect(await f.provider.execute(request(f.path, f.output))).toMatchObject({
      ok: false,
    });
    expect((await readFile(f.path)).equals(original)).toBe(true);
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await f.provider.close();
  }
});

it("retains failed output cleanup for close to retry", async () => {
  const f = await fixture("process.exit(7);");
  const rollback = SafeOutputTree.prototype.rollback;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "rollback")
    .mockImplementation(function (this: SafeOutputTree) {
      return this.outputRoot === f.output
        ? Promise.reject(new Error("fixture output cleanup failure"))
        : rollback.call(this);
    });
  try {
    expect(await f.provider.execute(request(f.path, f.output))).toMatchObject({
      ok: false,
      error: { cleanupIncomplete: true, cleanupResources: [f.output] },
    });
    await expect(f.provider.close()).rejects.toMatchObject({
      cleanupIncomplete: true,
    });
    expect((await lstat(f.output)).isDirectory()).toBe(true);
  } finally {
    spy.mockRestore();
    await f.provider.close();
  }
  await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("resolves returned cleanup failures when the exact output owner later closes", async () => {
  const f = await fixture("process.exit(7);");
  const rollback = SafeOutputTree.prototype.rollback;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "rollback")
    .mockImplementation(function (this: SafeOutputTree) {
      return this.outputRoot === f.output
        ? Promise.reject(new Error("fixture retained output cleanup"))
        : rollback.call(this);
    });
  try {
    const failed = await f.provider.execute(request(f.path, f.output));
    expect(failed).toMatchObject({
      ok: false,
      error: { cleanupIncomplete: true, cleanupResources: [f.output] },
    });
    if (failed.ok) throw new Error("Expected failed cleanup");
    const retried = await f.provider.close().catch((cause: unknown) => cause);
    expect(retried).toMatchObject({ cleanupIncomplete: true });
    spy.mockRestore();
    await f.provider.close();
    expect(failed.error.cleanupIncomplete).toBe(false);
    expect(failed.error.cleanupResources).toEqual([]);
    expect(retried).toMatchObject({
      cleanupIncomplete: false,
      cleanupResources: [],
    });
  } finally {
    spy.mockRestore();
    await f.provider.close();
  }
});

it.each(["retry succeeds", "retry fails"])(
  "retains successful engine diagnostics when workspace cleanup %s",
  async (outcome) => {
    const f = await fixture(
      "console.log('fixture stdout'); console.error('fixture warning'); fs.writeFileSync('generated/Probe.java', 'class Probe {}');",
    );
    const rollback = SafeOutputTree.prototype.rollback;
    let attempts = 0;
    let workspace: string | undefined;
    const spy = vi
      .spyOn(SafeOutputTree.prototype, "rollback")
      .mockImplementation(function (this: SafeOutputTree) {
        if (this.outputRoot !== f.output) {
          workspace = this.outputRoot;
          if (++attempts === 1 || outcome === "retry fails")
            return Promise.reject(
              new Error("fixture workspace cleanup failure"),
            );
        }
        return rollback.call(this);
      });
    try {
      const result = await f.provider.execute(request(f.path, f.output));
      expect(result).toMatchObject({
        ok: false,
        error: {
          capturedOutput: {
            stdout: "fixture stdout\n",
            stderr: "fixture warning\n",
            exit_code: 0,
            truncated: false,
          },
          cleanupIncomplete: outcome === "retry fails",
        },
      });
      if (outcome === "retry fails") {
        expect((await lstat(workspace!)).isDirectory()).toBe(true);
        expect(await f.provider.inspectAvailability()).toMatchObject({
          status: "unavailable",
          diagnostics: { cleanup_pending: true },
        });
        await expect(f.provider.close()).rejects.toMatchObject({
          cleanupIncomplete: true,
          capturedOutput: {
            stdout: "fixture stdout\n",
            stderr: "fixture warning\n",
          },
        });
      } else {
        await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await f.provider.inspectAvailability()).toMatchObject({
          status: "available",
        });
      }
    } finally {
      spy.mockRestore();
      await f.provider.close();
    }
    await expect(lstat(workspace!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("preserves a published manifest when descriptor cleanup remains pending", async () => {
  const f = await fixture(
    "fs.writeFileSync('generated/Probe.java', 'class Probe {}');",
  );
  const rollback = SafeOutputTree.prototype.rollback;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "rollback")
    .mockImplementation(function (this: SafeOutputTree) {
      return this.outputRoot === f.output && this.published
        ? Promise.reject(new Error("fixture published descriptor cleanup"))
        : rollback.call(this);
    });
  try {
    const result = await f.provider.execute(request(f.path, f.output));
    expect(result).toMatchObject({
      ok: false,
      error: {
        cleanupIncomplete: true,
        partialObservation: {
          operation: "decompile_jvm_artifact",
          normalized_result: {
            manifest: { path: join(f.output, "manifest.json") },
            sources: [{ relative_path: "sources/Probe.java" }],
          },
        },
      },
    });
    expect(await readFile(join(f.output, "sources/Probe.java"), "utf8")).toBe(
      "class Probe {}",
    );
    await expect(f.provider.close()).rejects.toMatchObject({
      partialObservation: {
        operation: "decompile_jvm_artifact",
        normalized_result: {
          manifest: { path: join(f.output, "manifest.json") },
        },
      },
    });
  } finally {
    spy.mockRestore();
    await f.provider.close();
  }
  expect((await lstat(f.output)).isDirectory()).toBe(true);
});

it("preserves the artifact owner's opaque cancellation reason", async () => {
  const f = await fixture();
  const reason = { marker: "artifact cancellation" };
  const write = vi.spyOn(SafeOutputTree.prototype, "write").mockRejectedValue(
    new ArtifactReaderFailure("cancelled", "artifact interrupted", {
      cancellation: { reason },
    }),
  );
  try {
    const result = await f.provider.execute(request(f.path, f.output));
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    if (result.ok) throw new Error("Expected artifact cancellation");
    expect(result.error.cause).toBe(reason);
  } finally {
    write.mockRestore();
    await f.provider.close();
  }
});

it.each(["rollback", "commit-and-rollback"] as const)(
  "retains published source Evidence in the MCP session when %s cleanup fails",
  async (phase) => {
    const f = await fixture(
      "fs.writeFileSync('generated/Probe.java', 'class Probe {}');",
    );
    const rollback = SafeOutputTree.prototype.rollback;
    const spy = vi
      .spyOn(SafeOutputTree.prototype, "rollback")
      .mockImplementation(function (this: SafeOutputTree) {
        return phase === "rollback" &&
          this.outputRoot === f.output &&
          this.published
          ? Promise.reject(new Error("published descriptor pending"))
          : rollback.call(this);
      });
    let published: (() => boolean) | undefined;
    const commit = SafeOutputTree.prototype.commit;
    const commitSpy = vi
      .spyOn(SafeOutputTree.prototype, "commit")
      .mockImplementation(function (this: SafeOutputTree, signal) {
        if (this.outputRoot === f.output) published = () => this.published;
        return commit.call(this, signal);
      });
    const close = OwnedFileHandle.prototype.close;
    const closeSpy = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(function (this: OwnedFileHandle) {
        return phase === "commit-and-rollback" && published?.()
          ? Promise.reject(new Error("published descriptor close failed"))
          : close.call(this);
      });
    const session = createTestBinarySession(() => {
      throw new Error("No native target expected");
    });
    const server = createServer(
      { kind: "session", session },
      { jvmAnalysis: f.provider },
    );
    const client = await linkFixtureClient(server, {
      name: "jvm-published-cleanup",
      version: "1",
    });
    try {
      const response = await client.callTool({
        name: "decompile_jvm_artifact",
        arguments: { path: f.path, output_directory: f.output },
      });
      const { error } = parseMcpToolError(response);
      const reference = jsonObjectSchema.parse(
        error.details?.partial_observation,
      );
      expect(reference.kind).toBe("retained-evidence");
      if (typeof reference.evidence_id !== "string")
        throw new Error("Missing retained Evidence identity");
      const evidence = parseEvidence(
        session.evidenceById(reference.evidence_id),
      );
      expect(error.code).toBe("cleanup_incomplete");
      expect(evidence.operation).toBe("decompile_jvm_artifact");
      expect(evidence.normalized_result).toMatchObject({
        manifest: { path: join(f.output, "manifest.json") },
        sources: [{ relative_path: "sources/Probe.java" }],
      });
      expect(evidence.evidence_id).toBe(reference.evidence_id);
      expect(await readFile(join(f.output, "sources/Probe.java"), "utf8")).toBe(
        "class Probe {}",
      );
    } finally {
      spy.mockRestore();
      closeSpy.mockRestore();
      commitSpy.mockRestore();
      await client.close();
      await server.close();
    }
  },
);
