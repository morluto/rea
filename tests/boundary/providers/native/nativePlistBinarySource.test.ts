import { open, truncate, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../../../src/domain/analysisErrorCore.js";
import { ArtifactFileCleanupFailure } from "../../../../src/resources/ArtifactFileOperation.js";
import { ProviderAdapterError } from "../../../../src/domain/providerAdapterError.js";
import { buildBinary, type PlistValue } from "plist";
import { NativeMacOSProvider } from "../../../../src/native/NativeMacOSProvider.js";
import {
  MAX_NATIVE_PLIST_BYTES,
  nativePlistBudgetLimit,
} from "../../../../src/domain/native/nativePlistBudgets.js";
import { MAX_JSON_DEPTH } from "../../../../src/domain/jsonValue.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { ok } from "../../../../src/domain/result.js";
import { analysisRefusalRemediation } from "../../../../src/domain/analysisRefusal.js";
import {
  NativeFixtureRunner,
  nativeMachoTarget,
} from "../../../fixtures/nativeCommands.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

class BinaryNativeRunner extends NativeFixtureRunner {
  readonly tools: string[] = [];

  override async run(tool: string, arguments_: readonly string[]) {
    this.tools.push(tool);
    return super.run(tool, arguments_);
  }
}

const binaryPath = async () => {
  const root = await createTestTempDirectory("rea-native-binary-plist-");
  const path = join(root, "selected.plist");
  await writeFile(path, Buffer.from("bplist00"));
  return { root, path };
};

const binaryClient = (root: string, runner: NativeFixtureRunner) => {
  const client = new NativeMacOSProvider({}, runner, "darwin").createClient(
    nativeMachoTarget(join(root, "target")),
  );
  onTestFinished(async () => {
    await client.close();
  });
  return client;
};

it("reports a binary source-size refusal as a typed resource limit", async () => {
  const { root, path } = await binaryPath();
  await truncate(path, MAX_NATIVE_PLIST_BYTES + 1);
  const runner = new BinaryNativeRunner({
    file: "Apple binary property list\n",
  });
  const client = binaryClient(root, runner);

  const result = await client.execute("inspect_plist", { path });
  if (result.ok) throw new Error("Expected file-size refusal");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "file-size",
    reportedLimits: { maximum_input_bytes: MAX_NATIVE_PLIST_BYTES },
    retryable: false,
    limit: {
      control_kind: "parameter",
      parameter: "max_input_bytes",
      effective_value: MAX_NATIVE_PLIST_BYTES,
      default_value: MAX_NATIVE_PLIST_BYTES,
      maximum: 512 * 1024 * 1024,
      // The file size is fully known, so it names the sufficient budget.
      required_value: MAX_NATIVE_PLIST_BYTES + 1,
      applies_at: "next_call",
    },
  });
  const projected = projectAnalysisError(result.error);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      refusal: {
        kind: "adjustable_budget",
        control: "max_input_bytes",
        effective_value: MAX_NATIVE_PLIST_BYTES,
        required_value: MAX_NATIVE_PLIST_BYTES + 1,
        unit: "bytes",
      },
    },
  });
  // Guidance comes from the refusal's owning formatter, not a fixed sentence.
  expect(projected.remediation.action).toBe(
    analysisRefusalRemediation({
      kind: "adjustable_budget",
      operation: "inspect_plist",
      budget: {
        ...nativePlistBudgetLimit("max_input_bytes", MAX_NATIVE_PLIST_BYTES),
        required_value: MAX_NATIVE_PLIST_BYTES + 1,
      },
    }),
  );
  expect(runner.tools).toEqual([]);
});

const nested = (depth: number): PlistValue =>
  depth === 0 ? 1 : [nested(depth - 1)];

it("names max_decode_bytes when the decoded representation exceeds it", async () => {
  // Three times the source length exceeds the 64 MiB decode estimate while
  // the source stays below the separate 64 MiB input budget.
  const { root, path } = await binaryPath();
  await writeFile(
    path,
    buildBinary({ data: Buffer.alloc(22 * 1024 * 1024, 0x78) }),
  );
  const runner = new BinaryNativeRunner({
    file: "Apple binary property list\n",
  });
  const client = binaryClient(root, runner);

  const result = await client.execute("inspect_plist", { path });
  if (result.ok) throw new Error("Expected decode budget refusal");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "memory",
    reportedLimits: {
      boundary: "plist-decode-bytes",
      maximum: 64 * 1024 * 1024,
    },
    retryable: false,
    limit: {
      control_kind: "parameter",
      parameter: "max_decode_bytes",
      effective_value: 64 * 1024 * 1024,
      default_value: 64 * 1024 * 1024,
      maximum: 512 * 1024 * 1024,
      applies_at: "next_call",
    },
  });
  const projected = projectAnalysisError(result.error);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      resource: "memory",
      refusal: {
        kind: "adjustable_budget",
        control: "max_decode_bytes",
        effective_value: 64 * 1024 * 1024,
        unit: "bytes",
      },
    },
  });
  expect(projected.remediation.action).toBe(
    analysisRefusalRemediation({
      kind: "adjustable_budget",
      operation: "inspect_plist",
      budget: nativePlistBudgetLimit("max_decode_bytes", 64 * 1024 * 1024),
    }),
  );
  const raised = await client.execute("inspect_plist", {
    path,
    max_decode_bytes: 256 * 1024 * 1024,
  });
  expect(raised.ok).toBe(true);
  expect(runner.tools).toEqual(["file", "file"]);
});

/** Replays per-format plutil conversions through the production runner seam. */
class ConvertRunner extends NativeFixtureRunner {
  constructor(private readonly conversions: Readonly<Record<string, string>>) {
    super({ file: "XML 1.0 document text\n" });
  }

  override async run(tool: string, arguments_: readonly string[]) {
    if (tool === "plutil" && arguments_[0] === "-convert") {
      const stdout = this.conversions[String(arguments_[1])] ?? "";
      return ok({
        tool,
        executable: `/usr/bin/${tool}`,
        executableSha256: "a".repeat(64),
        toolVersion: null,
        versionReason: "fixture",
        arguments: [...arguments_],
        stdout,
        stderr: "",
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: 0,
        exitCode: 0,
        signal: null,
      });
    }
    return super.run(tool, arguments_);
  }
}

/** A UTF-32 source sends inspection down plutil's conversion path. */
const utf32PlistPath = async () => {
  const { root, path } = await binaryPath();
  await writeFile(
    path,
    Buffer.concat([
      Buffer.from([0xff, 0xfe, 0x00, 0x00]),
      Buffer.from('<?xml version="1.0"?><plist><dict/></plist>', "utf16le"),
    ]),
  );
  return { root, path };
};

it("refuses plutil's JSON conversion beyond the max_decode_bytes budget", async () => {
  const { root, path } = await utf32PlistPath();
  const converted = `{"data":"${"x".repeat(2048)}"}`;
  const runner = new ConvertRunner({ json: converted });
  const client = binaryClient(root, runner);

  const result = await client.execute("inspect_plist", {
    path,
    max_decode_bytes: 1024,
  });
  if (result.ok) throw new Error("Expected decode budget refusal");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "memory",
    reportedLimits: { boundary: "plist-decode-bytes", maximum: 1024 },
    retryable: false,
    limit: {
      control_kind: "parameter",
      parameter: "max_decode_bytes",
      effective_value: 1024,
      maximum: 512 * 1024 * 1024,
      applies_at: "next_call",
    },
  });
  // A later XML conversion may be larger, so the JSON size is no sufficient
  // budget and must not be claimed as one.
  expect(result.error.limit).not.toHaveProperty("required_value");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "resource_constraint",
    details: {
      refusal: {
        kind: "adjustable_budget",
        control: "max_decode_bytes",
        effective_value: 1024,
      },
    },
  });
  expect(
    (projectAnalysisError(result.error).details as { refusal: object }).refusal,
  ).not.toHaveProperty("required_value");
});

it("refuses plutil's XML conversion beyond the max_decode_bytes budget", async () => {
  const { root, path } = await utf32PlistPath();
  // An unsafe integral literal asks the XML conversion for number types.
  const converted = "<plist><dict>".padEnd(2048, " ") + "</dict></plist>";
  const convertedBytes = Buffer.byteLength(converted);
  const runner = new ConvertRunner({
    json: '{"n": 9007199254740993}',
    xml1: converted,
  });
  const client = binaryClient(root, runner);

  const result = await client.execute("inspect_plist", {
    path,
    max_decode_bytes: 1024,
  });
  if (result.ok) throw new Error("Expected decode budget refusal");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "memory",
    reportedLimits: { boundary: "plist-decode-bytes", maximum: 1024 },
    limit: {
      parameter: "max_decode_bytes",
      effective_value: 1024,
      required_value: convertedBytes,
    },
  });
});

it("names the fixed binary plist nesting allowance instead of host memory", async () => {
  const refusal = {
    allowance: "The native plist nesting allowance",
    limit: MAX_JSON_DEPTH - 3,
    unit: "levels",
  };
  const limits = {
    boundary: "plist-nesting-depth",
    maximum: MAX_JSON_DEPTH - 3,
  };
  const { root, path } = await binaryPath();
  await writeFile(path, buildBinary(nested(MAX_JSON_DEPTH - 1)));
  const runner = new BinaryNativeRunner({
    file: "Apple binary property list\n",
  });
  const client = binaryClient(root, runner);

  const result = await client.execute("inspect_plist", { path });
  if (result.ok) throw new Error("Expected nesting allowance refusal");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "memory",
    reportedLimits: limits,
    retryable: false,
    fixedAllowance: { kind: "parser" },
  });
  const projected = projectAnalysisError(result.error);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      resource: "memory",
      reported_limits: limits,
      refusal: {
        kind: "fixed_ceiling",
        allowance_kind: "parser",
        ...refusal,
      },
    },
  });
  expect(projected.remediation.action).toBe(
    analysisRefusalRemediation({
      kind: "fixed_ceiling",
      operation: "inspect_plist",
      ceiling: {
        name: refusal.allowance,
        kind: "parser",
        limit: refusal.limit,
        unit: refusal.unit,
      },
    }),
  );
  expect(runner.tools).toEqual(["file"]);
});

it("keeps a malformed binary plist as a selected-input failure", async () => {
  const { root, path } = await binaryPath();
  await writeFile(path, Buffer.from("bplist00bad"));
  const runner = new BinaryNativeRunner({
    file: "Apple binary property list\n",
  });
  const client = binaryClient(root, runner);

  const result = await client.execute("inspect_plist", { path });
  if (result.ok) throw new Error("Expected malformed input failure");
  expect(result.error).toBeInstanceOf(AnalysisInputError);
  expect(runner.tools).toEqual(["file"]);
});

it("rejects a reachable binary date with an invalid marker before projection", async () => {
  const { root, path } = await binaryPath();
  const bytes = Buffer.from(
    buildBinary({ date: new Date("2001-01-01T00:00:00.100Z") }),
  );
  // Date marker followed by 0.1 seconds since the 2001 plist epoch.
  const encodedDate = Buffer.from("333fb999999999999a", "hex");
  const offset = bytes.indexOf(encodedDate);
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(bytes.indexOf(encodedDate, offset + 1)).toBe(-1);
  bytes[offset] = 0x30;
  await writeFile(path, bytes);
  const runner = new BinaryNativeRunner({
    file: "Apple binary property list\n",
  });
  const client = binaryClient(root, runner);

  const result = await client.execute("inspect_plist", { path });

  if (result.ok) throw new Error("Expected malformed date input failure");
  expect(result.error).toBeInstanceOf(AnalysisInputError);
  expect(result.error).toMatchObject({
    issues: [
      {
        path: ["path"],
        reason: "invalid_value",
      },
    ],
  });
  expect(runner.tools).toEqual(["file"]);
});

it("preserves the exact caller cancellation reason during a binary read", async () => {
  const { root, path } = await binaryPath();
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const originalRead = prototype.read;
  const reason = { caller: "binary-plist-read" };
  const controller = new AbortController();
  const read = vi
    .spyOn(prototype, "read")
    .mockImplementationOnce(async function (
      this: FileHandle,
      ...args: Parameters<FileHandle["read"]>
    ) {
      const result = await Reflect.apply(originalRead, this, args);
      controller.abort(reason);
      return result;
    });
  onTestFinished(() => read.mockRestore());
  const client = binaryClient(
    root,
    new BinaryNativeRunner({ file: "Apple binary property list\n" }),
  );

  const result = await client.execute(
    "inspect_plist",
    { path },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected cancellation");
  expect(result.error).toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cause).toBe(reason);
});

it("preserves a physical EIO when a pending binary read is then aborted", async () => {
  const { root, path } = await binaryPath();
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const reason = { caller: "abort-then-eio" };
  const primary = Object.assign(new Error("controlled binary read EIO"), {
    code: "EIO",
  });
  const controller = new AbortController();
  const read = vi
    .spyOn(prototype, "read")
    .mockImplementationOnce(async function (this: FileHandle) {
      controller.abort(reason);
      throw primary;
    });
  onTestFinished(() => read.mockRestore());
  const client = binaryClient(
    root,
    new BinaryNativeRunner({ file: "Apple binary property list\n" }),
  );

  const result = await client.execute(
    "inspect_plist",
    { path },
    { signal: controller.signal },
  );

  if (result.ok) throw new Error("Expected physical read failure");
  expect(result.error).toBeInstanceOf(ProviderAdapterError);
  expect(result.error.cause).toBe(primary);
});

it("retains the exact binary descriptor owner when reading and closing fail", async () => {
  const { root, path } = await binaryPath();
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const primary = Object.assign(new Error("controlled binary read failure"), {
    code: "EIO",
  });
  const cleanup = new Error("controlled binary descriptor close failure");
  let attempts = 0;
  let release: (() => Promise<void>) | undefined;
  const read = vi
    .spyOn(prototype, "read")
    .mockImplementationOnce(async function (this: FileHandle) {
      release = this.close.bind(this);
      this.close = async () => {
        attempts += 1;
        if (attempts < 3) throw cleanup;
        await release!();
      };
      throw primary;
    });
  onTestFinished(async () => {
    read.mockRestore();
    await release?.();
  });
  const client = binaryClient(
    root,
    new BinaryNativeRunner({ file: "Apple binary property list\n" }),
  );

  const result = await client.execute("inspect_plist", { path });
  if (result.ok) throw new Error("Expected failed read and close");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toContain(path);
  expect(result.error.cause).toBeInstanceOf(ArtifactFileCleanupFailure);
  const failure = result.error.cause as ArtifactFileCleanupFailure;
  expect(failure.fileCleanupFailure.outcome).toEqual({
    kind: "failed",
    cause: primary,
  });
  expect(failure.fileCleanupFailure.cleanupCause).toBe(cleanup);

  expect((await client.close()).ok).toBe(false);
  expect(attempts).toBe(2);
  expect((await client.close()).ok).toBe(true);
  expect(attempts).toBe(3);
  expect(result.error.cleanupIncomplete).toBe(false);
});
