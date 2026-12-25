import { getEventListeners } from "node:events";
import { execFile } from "node:child_process";
import {
  chmod,
  open,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { closeCliResources, createCli } from "../../../src/cli.js";
import { cliOutcomeFromResult } from "../../../src/cliLogging.js";
import { parseCliJsonInput } from "../../../src/cli/cliJsonInput.js";
import { cliJavaScriptSourcePaths } from "../../../src/cli/javascriptApplicationAnalysis.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { analysisCliErrorEnvelopeSchema } from "../../../src/contracts/errorSchemas.js";
import { readWithoutFifoWriter } from "../../fixtures/fifoInput.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const runCli = async (arguments_: readonly string[]): Promise<unknown> => {
  let stdout = "";
  await createCli({}).serve([...arguments_, "--json"], {
    env: {},
    stdout: (chunk) => {
      stdout += chunk;
    },
    exit: () => undefined,
  });
  return JSON.parse(stdout) as unknown;
};

const readInputOutcome = async (
  ...args: Parameters<typeof parseCliJsonInput>
) => cliOutcomeFromResult(await parseCliJsonInput(...args));

const fileReadFailure = (path: string, message: unknown) => ({
  failure: { kind: "analysis" },
  value: {
    code: "invalid_request",
    input_path: path,
    input_reason: "read-failed",
    details: {
      issues: [{ path: [], reason: "invalid_value", message }],
    },
  },
});

describe("CLI JSON file selection", () => {
  it("accepts a symlink to a regular JSON file", async ({ skip }) => {
    const root = await createTestTempDirectory("rea-json-input-symlink-");
    const path = join(root, "input.json");
    const selected = join(root, "selected.json");
    await writeFile(path, '{"value":"valid �, é, and 😀"}');
    try {
      await symlink(path, selected, "file");
    } catch (cause) {
      if (
        process.platform === "win32" &&
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "EPERM"
      )
        skip("Windows symlink creation requires unavailable privileges");
      throw cause;
    }
    expect(await parseCliJsonInput(selected, "test-input")).toEqual({
      ok: true,
      value: { value: "valid �, é, and 😀" },
    });
  });

  it.runIf(process.platform === "win32")(
    "retains the caller's junction path when locating malformed JSON",
    async () => {
      const root = await createTestTempDirectory("rea-json-junction-");
      const target = await createTestTempDirectory("rea-json-target-");
      const alias = join(root, "alias");
      await writeFile(join(target, "input.json"), "[1,]");
      await symlink(target, alias, "junction");
      const selected = join(alias, "input.json");
      expect(await readInputOutcome(selected, "test-input")).toMatchObject({
        failure: { kind: "analysis" },
        value: {
          input_path: selected,
          input_reason: "invalid-json",
          details: { issues: [{ observed: { line: 1, column: 4 } }] },
        },
      });
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["a named pipe", "a symlink to a named pipe"])(
    "rejects %s without waiting for a writer",
    async (kind) => {
      const root = await createTestTempDirectory("rea-json-input-fifo-");
      const fifoPath = join(root, "input.pipe");
      await promisify(execFile)("mkfifo", [fifoPath]);
      const selected =
        kind === "a named pipe" ? fifoPath : join(root, "selected.json");
      if (selected !== fifoPath) await symlink(fifoPath, selected, "file");

      const outcome = await readWithoutFifoWriter(fifoPath, () =>
        readInputOutcome(selected, "test-input"),
      );
      expect(outcome.state).toBe("completed");
      if (outcome.state !== "completed")
        throw new Error("JSON read waited for a FIFO writer");
      expect(outcome.result).toMatchObject(
        fileReadFailure(selected, expect.stringContaining("(ENOTFILE)")),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a character device before parsing JSON bytes",
    async () => {
      expect(await readInputOutcome("/dev/null", "test-input")).toMatchObject(
        fileReadFailure("/dev/null", expect.stringContaining("(ENOTFILE)")),
      );
    },
  );
});

describe("CLI JSON streamed input", () => {
  it("preserves native JSON meanings through chunked file parsing", async () => {
    const root = await createTestTempDirectory("rea-json-input-chunks-");
    const path = join(root, "input.json");
    const documents = [
      "null",
      "false",
      "-0",
      "1e400",
      JSON.stringify({ "": "", next: ["", "a\u0000\n", ""] }),
      '{"__proto__":{"observed":true},"constructor":2,"duplicate":1,"duplicate":3}',
      JSON.stringify({
        text: `${"x".repeat(65_524)}😀漢字�`,
        escaped: "\ud800",
      }),
      JSON.stringify({ [`${"x".repeat(70_000)}😀`]: "long key" }),
      JSON.stringify(
        Array.from({ length: 4_000 }, (_, id) => ({ id, text: "å" })),
      ),
    ];
    for (const text of documents) {
      await writeFile(path, `${" ".repeat(9 * 1024 * 1024)}${text}`);
      const parsed = await parseCliJsonInput(path, "test-input");
      if (!parsed.ok) throw parsed.error.analysis;
      expect(parsed.value).toEqual(JSON.parse(text));
      if (text.includes("__proto__")) {
        if (typeof parsed.value !== "object" || parsed.value === null)
          throw new Error("Expected the parsed object");
        expect(Object.getPrototypeOf(parsed.value)).toBe(Object.prototype);
        expect(Object.hasOwn(parsed.value, "__proto__")).toBe(true);
      }
    }
  });

  const invalidFile = (path: string) => ({
    failure: { kind: "analysis" },
    value: {
      code: "invalid_request",
      input_path: path,
      input_reason: "invalid-json",
    },
  });

  it.each([
    "",
    "[1,]",
    "{} {}",
    '{"value":',
    '"unterminated',
    "\u00a0{}",
    "{\u000b}",
    "01",
    "NaN",
    '"\u0001"',
  ])("rejects streamed JSON syntax violations (%j)", async (text) => {
    const root = await createTestTempDirectory("rea-json-input-invalid-");
    const path = join(root, "input.json");
    await writeFile(path, `${" ".repeat(9 * 1024 * 1024)}${text}`);
    expect(await readInputOutcome(path, "test-input")).toMatchObject(
      invalidFile(path),
    );
  });

  it("keeps malformed source excerpts out of native and streamed file diagnostics", async () => {
    const root = await createTestTempDirectory("rea-json-input-excerpt-");
    const path = join(root, "input.json");
    for (const prefix of ["", " ".repeat(9 * 1024 * 1024)]) {
      await writeFile(path, `${prefix}{"$ref":"https://u:p@h","":NaN}`);
      const result = await readInputOutcome(path, "test-input");
      expect(result).toMatchObject(invalidFile(path));
      expect(JSON.stringify(result)).not.toContain("u:p@h");
    }
  });

  it("names a leading byte-order mark in small and streamed files", async () => {
    const root = await createTestTempDirectory("rea-json-input-bom-");
    const path = join(root, "input.json");
    for (const body of ["{}", `${" ".repeat(9 * 1024 * 1024)}{}`]) {
      await writeFile(path, `\uFEFF${body}`);
      expect(await readInputOutcome(path, "test-input")).toMatchObject({
        failure: { kind: "analysis" },
        value: {
          input_reason: "invalid-json",
          details: {
            issues: [
              {
                message: expect.stringMatching(
                  /byte-order mark.*UTF-8 without a byte-order mark/iu,
                ),
              },
            ],
          },
        },
      });
    }
  });

  it.each([
    {
      name: "malformed bytes within a string",
      invalid: Buffer.from([0xf0, 0x28, 0x8c, 0xbc, 0x22]),
    },
    {
      name: "an incomplete character at EOF",
      invalid: Buffer.from([0xe2, 0x82]),
    },
  ])("rejects $name in small and streamed files", async ({ invalid }) => {
    const root = await createTestTempDirectory("rea-json-input-utf8-");
    const path = join(root, "input.json");
    for (const prefix of [
      '"',
      `${" ".repeat(9 * 1024 * 1024)}"${"x".repeat(65_534)}`,
    ]) {
      await writeFile(path, Buffer.concat([Buffer.from(prefix), invalid]));
      expect(await readInputOutcome(path, "test-input")).toMatchObject({
        failure: { kind: "analysis" },
        value: {
          input_reason: "invalid-json",
          details: { issues: [{ message: "JSON input is not valid UTF-8" }] },
        },
      });
    }
  });
});

describe("CLI JSON input", () => {
  it("distinguishes inline syntax failures from explicit JSON paths", async () => {
    const root = await createTestTempDirectory("rea-json-input-kind-");
    const missing = join(root, "missing.json");
    expect(await parseCliJsonInput("{", "test-input")).toMatchObject({
      ok: false,
      kind: "invalid-inline",
      error: {
        analysis: {
          _tag: "AnalysisInputError",
          issues: [{ path: [], observed: { line: 1, column: 2 } }],
        },
      },
    });
    expect(await parseCliJsonInput(missing, "test-input")).toMatchObject({
      ok: false,
      kind: "input-failure",
      error: { input: { input_path: missing, input_reason: "read-failed" } },
    });
  });

  it("accepts a falsy inline JSON document", async () => {
    expect(await parseCliJsonInput("false", "test-input")).toEqual({
      ok: true,
      value: false,
    });
  });

  it.each([
    ["a missing file", "ENOENT"],
    ["a directory", "EISDIR"],
  ] as const)(
    "lists the system cause when %s cannot be read",
    async (kind, code) => {
      const root = await createTestTempDirectory("rea-json-input-cause-");
      const path = kind === "a directory" ? root : join(root, "missing.json");
      expect(await readInputOutcome(path, "test-input")).toMatchObject(
        fileReadFailure(
          path,
          `The JSON input file could not be read (${code}): ${path}`,
        ),
      );
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "projects a real permission denial as access_denied",
    async () => {
      const root = await createTestTempDirectory("rea-json-input-denied-");
      const path = join(root, "input.json");
      await writeFile(path, "{}");
      await chmod(path, 0o000);
      onTestFinished(() => chmod(path, 0o600));
      const result = await runCli(["inspect-analysis-view", path]);
      expect(analysisCliErrorEnvelopeSchema.parse(result)).toMatchObject({
        error: "Application workflow failed",
        code: "access_denied",
        category: "unavailable",
        details: {
          operation: "inspect_analysis_view",
          path,
          system_code: "EACCES",
          boundary: "filesystem-read",
        },
        input_path: path,
        input_reason: "read-failed",
        remediation: { action: expect.stringContaining("read access") },
      });
    },
  );
});

describe("CLI JSON file cancellation", () => {
  const writeSelection = async (): Promise<string> => {
    const root = await createTestTempDirectory("rea-json-input-cancel-");
    const path = join(root, "paths.json");
    await writeFile(path, JSON.stringify(["main.js", "package.json"]));
    return path;
  };

  it("reports cancellation through --source-paths-json selection", async () => {
    const path = await writeSelection();
    const controller = new AbortController();
    controller.abort();
    expect(
      await cliJavaScriptSourcePaths(["index.js"], path, controller.signal),
    ).toMatchObject({
      ok: false,
      error: { analysis: { _tag: "AnalysisCancelledError" } },
    });
  });

  it("still reads the selection when the signal is not aborted", async () => {
    const path = await writeSelection();
    expect(
      await cliJavaScriptSourcePaths(
        ["index.js"],
        path,
        new AbortController().signal,
      ),
    ).toEqual({ ok: true, value: ["index.js", "main.js", "package.json"] });
  });
});

describe("CLI JSON standard input", () => {
  it.each([
    ['["😀",]', 7, "JSON value"],
    ["[/*comment*/1]", 2, "comment"],
    ['{"key" 42}', 8, "colon"],
  ] as const)(
    "reports one-based UTF-16 columns in strict JSON for %s",
    async (text, column, hint) => {
      const result = await readInputOutcome("-", "test-input", undefined, {
        stdin: Readable.from([text]),
      });
      expect(result).toMatchObject({
        failure: { kind: "analysis" },
        value: {
          input_reason: "invalid-json",
          message: expect.stringContaining(hint),
          details: { issues: [{ observed: { line: 1, column } }] },
        },
      });
    },
  );

  it("preserves the input failure when nesting exceeds the diagnostic parser stack", async () => {
    const result = await readInputOutcome("-", "test-input", undefined, {
      stdin: Readable.from(["[".repeat(20_000)]),
    });
    expect(result).toMatchObject({
      failure: { kind: "analysis" },
      value: {
        code: "invalid_request",
        input_reason: "invalid-json",
        details: { issues: [{ reason: "invalid_format", expected: "JSON" }] },
      },
    });
  });

  it("rejects empty stdin with invalid-json", async () => {
    const stream = Readable.from([]);
    const result = await readInputOutcome("-", "test-input", undefined, {
      stdin: stream,
    });
    expect(result).toMatchObject({
      failure: { kind: "analysis" },
      value: {
        code: "invalid_request",
        input_path: "-",
        input_reason: "invalid-json",
        details: {
          issues: [{ path: [], reason: "invalid_format" }],
        },
      },
    });
  });

  it("reports the fixed JSON stdin ceiling and the file input option", async () => {
    const stream = Readable.from([Buffer.alloc(8 * 1024 * 1024 + 1, 0x78)]);
    const result = await readInputOutcome("-", "test-input", undefined, {
      stdin: stream,
    });
    expect(result).toMatchObject({
      failure: { kind: "analysis" },
      value: {
        code: "resource_constraint",
        input_path: "-",
        input_reason: "too-large",
        retry_class: "never",
        remediation: {
          action: expect.stringContaining("Pass a local JSON file path"),
        },
        details: {
          resource: "memory",
          refusal: {
            kind: "fixed_ceiling",
            allowance: "The CLI JSON stdin allowance",
            limit: 8 * 1024 * 1024,
            unit: "bytes",
          },
        },
      },
    });
  });
});

describe("CLI JSON stdin cancellation and encoding", () => {
  it.each([false, true])(
    "interrupts an idle stdin read (partial input: %s)",
    async (partial) => {
      const controller = new AbortController();
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const stream = new Readable({
        read() {
          started();
        },
      });
      onTestFinished(() => {
        stream.destroy();
      });
      if (partial) stream.push('{"partial":');
      const pending = readInputOutcome("-", "test-input", controller.signal, {
        stdin: stream,
      });
      await reading;
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort("stop idle stdin");
      await expect(pending).resolves.toMatchObject({
        failure: { kind: "analysis" },
        value: { code: "cancelled" },
      });
      expect(stream.destroyed).toBe(true);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    },
  );

  it("reads UTF-8 split between chunks and accepts the exact byte limit", async () => {
    const prefix = Buffer.from('{"label":"');
    const suffix = Buffer.from('中文🦀�"}');
    const padding = Buffer.alloc(
      8 * 1024 * 1024 - prefix.length - suffix.length,
      0x61,
    );
    const result = await parseCliJsonInput("-", "test-input", undefined, {
      stdin: Readable.from([
        prefix,
        padding,
        ...[...suffix].map((byte) => Buffer.from([byte])),
      ]),
    });
    expect(result).toEqual({
      ok: true,
      value: { label: `${"a".repeat(padding.length)}中文🦀�` },
    });
  });

  it("projects cancellation during stdin snapshot sealing", async () => {
    const controller = new AbortController();
    const stream = Readable.from([
      JSON.stringify(Array.from({ length: 20_000 }, (_, index) => ({ index }))),
    ]);
    stream.once("end", () =>
      setImmediate(() => controller.abort("stop sealing")),
    );
    await expect(
      readInputOutcome("-", "test-input", controller.signal, {
        stdin: stream,
        snapshot: true,
      }),
    ).resolves.toMatchObject({
      failure: { kind: "analysis" },
      value: { code: "cancelled" },
    });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("seals stdin snapshots and releases the abort listener on success", async () => {
    const controller = new AbortController();
    const result = await parseCliJsonInput(
      "-",
      "test-input",
      controller.signal,
      {
        stdin: Readable.from(['{"nested":{"value":1}}']),
        snapshot: true,
      },
    );
    expect(result).toEqual({ ok: true, value: { nested: { value: 1 } } });
    if (result.ok) expect(Object.isFrozen(result.value)).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("preserves stdin physical failure and releases the abort listener", async () => {
    const controller = new AbortController();
    const stream = new Readable({
      read() {
        this.destroy(Object.assign(new Error("read failed"), { code: "EIO" }));
      },
    });
    expect(
      await readInputOutcome("-", "test-input", controller.signal, {
        stdin: stream,
      }),
    ).toMatchObject({
      failure: { kind: "analysis" },
      value: { input_path: "-", input_reason: "read-failed" },
    });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe("CLI JSON file cleanup", () => {
  const refuseCloses = (onClose?: () => void) => {
    const owners = new Set<OwnedFileHandle>();
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        owners.add(this);
        onClose?.();
        throw new Error("injected file close failure");
      });
    onTestFinished(async () => {
      close.mockRestore();
      for (const owner of owners) await owner.close();
    });
    return { owners, close };
  };

  const jsonFile = async (prefix: string) => {
    const root = await createTestTempDirectory(prefix);
    const path = join(root, "input.json");
    await writeFile(path, '{"value":1}');
    return path;
  };

  it("retains a file whose close fails until final CLI cleanup", async () => {
    const path = await jsonFile("rea-json-input-close-");
    const { owners, close } = refuseCloses();
    const parsed = await parseCliJsonInput(path, "test-input");
    expect(parsed).toMatchObject({ ok: false, kind: "input-failure" });
    expect(cliOutcomeFromResult(parsed)).toMatchObject({
      failure: { kind: "analysis" },
      value: {
        code: "cleanup_incomplete",
        input_path: path,
        details: { cleanup: "incomplete", resources: [path] },
      },
    });
    const [owner] = owners;
    expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
    close.mockRestore();
    await closeCliResources();
    expect(owner?.handle.fd).toBe(-1);
  });

  it("keeps a cancellation recorded during close beside the incomplete cleanup", async () => {
    const path = await jsonFile("rea-json-input-close-cancel-");
    const controller = new AbortController();
    refuseCloses(() => controller.abort("stop"));
    expect(
      await readInputOutcome(path, "test-input", controller.signal),
    ).toMatchObject({
      failure: { kind: "analysis" },
      value: {
        code: "cleanup_incomplete",
        input_path: path,
        details: { cleanup: "incomplete", execution_failure: "cancelled" },
      },
    });
  });

  const failRead = async (code: string) => {
    const path = await jsonFile("rea-json-input-read-");
    const probe = await open(path);
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const getCode = vi.fn<() => string | undefined>().mockReturnValueOnce(code);
    const failure = Object.defineProperty(
      new Error("injected read failure"),
      "code",
      { get: getCode },
    );
    const read = vi.spyOn(prototype, "read").mockRejectedValue(failure);
    onTestFinished(() => read.mockRestore());
    return { path, getCode };
  };

  it.each(["EACCES", "EPERM", "EIO"])(
    "uses the first reported %s when a descriptor read fails",
    async (code) => {
      const { path, getCode } = await failRead(code);
      const result = await readInputOutcome(path, "test-input");
      if (code === "EIO") {
        expect(result).toMatchObject(
          fileReadFailure(path, expect.stringContaining("(EIO)")),
        );
      } else {
        expect(result).toMatchObject({
          failure: { kind: "analysis" },
          value: {
            code: "access_denied",
            input_path: path,
            input_reason: "read-failed",
            details: { system_code: code, path, boundary: "filesystem-read" },
          },
        });
      }
      expect(getCode).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["EIO", "invalid_request"],
    ["EPERM", "access_denied"],
  ])(
    "keeps a descriptor read failure (%s) beside the incomplete cleanup",
    async (code, execution_failure) => {
      const { path, getCode } = await failRead(code);
      refuseCloses();
      expect(await readInputOutcome(path, "test-input")).toMatchObject({
        failure: { kind: "analysis" },
        value: {
          code: "cleanup_incomplete",
          input_path: path,
          details: {
            cleanup: "incomplete",
            execution_failure,
          },
        },
      });
      expect(getCode).toHaveBeenCalledOnce();
    },
  );
});
