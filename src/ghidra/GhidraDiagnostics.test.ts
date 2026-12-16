import { ProcessOutputTokenScanner } from "../process/ProcessOutputTokenScanner.js";
import {
  GHIDRA_DIAGNOSTIC_EXCERPT_BYTES,
  ghidraDiagnosticStream,
  ghidraFailureOutput,
  ghidraLauncherFailure,
  createGhidraDiagnostics,
} from "./GhidraDiagnostics.js";
import { describe, expect, it } from "vitest";

it("keeps request output and provenance without projecting launcher history", () => {
  const output = { text: "launcher output", bytes: 15, observedBytes: 15 };
  const options = {
    targetPath: "./caller-selected/../target",
    targetSha256: "a".repeat(64),
    transport: "unix-socket" as const,
    providerVersion: "12.1.4",
    profileDigest: "b".repeat(64),
    runtimeRoot: "/owned/runtime",
    snapshot: { stdout: output, stderr: output, exitCode: null, signal: null },
    previous: {},
    failure_output: { stdout: { text: "query output" }, complete: false },
  };
  const request = createGhidraDiagnostics({ ...options, scope: "request" });
  expect(request).toMatchObject({
    diagnostic_scope: "request",
    target_path: options.targetPath,
    target_sha256: options.targetSha256,
    profile_digest: options.profileDigest,
    runtime_root: options.runtimeRoot,
    failure_output: options.failure_output,
  });
  expect(request).not.toHaveProperty("stdout");
  expect(request).not.toHaveProperty("stderr");
  expect(createGhidraDiagnostics(options)).toMatchObject({
    stdout: { text: output.text },
    stderr: { text: output.text },
    failure_output: options.failure_output,
  });
});

it("keeps cached session output owned while projecting historical request coordinates", () => {
  const previous = {
    target_path: "/selected/target",
    ghidra_log_path: "/owned/project/ghidra.log",
    stdout: { text: "old launcher output" },
    stderr: { text: "old launcher stderr" },
    launch_support: [{ stdout: "JDK version" }],
    failure_output: { stdout: { text: "old request" }, complete: true },
  };
  const request = createGhidraDiagnostics({
    scope: "request",
    targetPath: "/selected/target",
    targetSha256: "a".repeat(64),
    transport: "unix-socket",
    providerVersion: "12.1.4",
    profileDigest: "b".repeat(64),
    previous,
  });
  expect(request).toEqual({
    diagnostic_scope: "request",
    target_path: previous.target_path,
    ghidra_log_path: previous.ghidra_log_path,
  });
  expect(previous.stdout.text).toBe("old launcher output");
  expect(previous.failure_output.stdout.text).toBe("old request");
});

it("does not reuse historical operation-scoped failure output without a current owner", () => {
  const diagnostics = createGhidraDiagnostics({
    targetPath: "/tmp/target",
    targetSha256: "a".repeat(64),
    transport: "unix-socket",
    providerVersion: "11.4",
    profileDigest: "b".repeat(64),
    previous: {
      stdout: { text: "historical OOME" },
      failure_output: {
        stdout: { text: "historical OOME" },
        stderr: { text: "" },
        complete: true,
      },
    },
  });

  expect(diagnostics.stdout).toEqual({ text: "historical OOME" });
  expect(diagnostics).not.toHaveProperty("failure_output");
  expect(diagnostics).not.toHaveProperty("stop_requested");
});

it.each([false, true])(
  "redacts credential tails only when the captured line's right edge is incomplete (open=%s)",
  (open) => {
    const scanner = new ProcessOutputTokenScanner("java.lang.OutOfMemoryError");
    const prefix = Buffer.from("prior operation prefix ");
    scanner.scan(prefix, 0);
    const suffix = Buffer.from(
      open
        ? "java.lang.OutOfMemoryError: e-trans"
        : "java.lang.OutOfMemoryError: Java heap space\n",
    );
    scanner.scan(suffix, prefix.length);
    const marker = scanner.latestWithin(
      prefix.length,
      prefix.length + suffix.length,
    );
    if (marker === undefined) throw new Error("Expected confirmed class token");
    const stream = { text: "", bytes: 0, observedBytes: suffix.length };
    const output = ghidraFailureOutput(
      {
        snapshot: {
          stdout: stream,
          stderr: stream,
          exitCode: null,
          signal: null,
        },
        complete: false,
        markers: [{ stream: "stderr", ...marker }],
      },
      "e-transport-secret",
      false,
    );
    expect(output).toMatchObject({
      observed_oome: [
        {
          line: open
            ? "java.lang.OutOfMemoryError: [REDACTED]"
            : "java.lang.OutOfMemoryError: Java heap space",
          line_complete: !open,
          truncated: true,
        },
      ],
    });
  },
);

it("retains a redacted launcher refusal after clipping its raw output", () => {
  const line =
    "java.io.FileNotFoundException: C:\\Users\\a b\\secret-token\\java_home.save (ACCESS IS DENIED)";
  const tail = "x".repeat(GHIDRA_DIAGNOSTIC_EXCERPT_BYTES);
  const text = `${line}\n${tail}`;
  const stream = {
    text,
    bytes: Buffer.byteLength(text),
    observedBytes: Buffer.byteLength(text),
  };
  const empty = { text: "", bytes: 0, observedBytes: 0 };
  const output = ghidraFailureOutput(
    {
      snapshot: { stdout: empty, stderr: stream, exitCode: 1, signal: null },
      complete: true,
    },
    "secret-token",
    false,
  );
  expect(output).toMatchObject({
    stderr: { text: tail },
    launcher_failures: {
      failures: [
        {
          kind: "java_home_save_denied",
          stream: "stderr",
          line: "java.io.FileNotFoundException: C:\\Users\\a b\\[REDACTED]\\java_home.save (ACCESS IS DENIED)",
          path: "C:\\Users\\a b\\[REDACTED]\\java_home.save",
        },
      ],
      truncated: false,
    },
  });
  expect(JSON.stringify(output)).not.toContain("secret-token");
});

it.each([
  [undefined, false],
  [true, true],
] as const)(
  "carries the supervisor's stop request into exit diagnostics (%s)",
  (stopRequested, expected) => {
    const stream = { text: "", bytes: 0, observedBytes: 0 };
    const diagnostics = createGhidraDiagnostics({
      targetPath: "/tmp/target",
      targetSha256: "a".repeat(64),
      transport: "unix-socket",
      providerVersion: "12.1.4",
      profileDigest: "b".repeat(64),
      previous: {},
      snapshot: {
        stdout: stream,
        stderr: stream,
        exitCode: null,
        signal: "SIGKILL",
        ...(stopRequested === undefined ? {} : { stopRequested }),
      },
    });
    expect(diagnostics.exit_signal).toBe("SIGKILL");
    expect(diagnostics.stop_requested).toBe(expected);
  },
);

it("carries only the latest launcher output in an error, with its byte counts", () => {
  const latest = "last line: startup timed out\n";
  const retained = `${"x".repeat(GHIDRA_DIAGNOSTIC_EXCERPT_BYTES)}${latest}`;
  const bytes = Buffer.byteLength(retained);
  const projected = ghidraDiagnosticStream(
    { text: retained, bytes, observedBytes: bytes + 1_000 },
    undefined,
  ) as {
    text: string;
    bytes: number;
    retained_bytes: number;
    text_bytes: number;
  };
  expect(projected.text.endsWith(latest)).toBe(true);
  expect(Buffer.byteLength(projected.text)).toBe(projected.text_bytes);
  expect(projected).toMatchObject({
    bytes: bytes + 1_000,
    retained_bytes: bytes,
    text_bytes: GHIDRA_DIAGNOSTIC_EXCERPT_BYTES,
  });
});

it("keeps short launcher output whole", () => {
  expect(
    ghidraDiagnosticStream(
      { text: "ok\n", bytes: 3, observedBytes: 3 },
      undefined,
    ),
  ).toEqual({ text: "ok\n", bytes: 3, retained_bytes: 3 });
});

describe("Ghidra launcher failure lines", () => {
  it.each([
    [
      "another denied path",
      "java.io.FileNotFoundException: C:\\x\\other.txt (Access is denied)",
    ],
    [
      "a different failure for the file",
      "java.io.FileNotFoundException: C:\\x\\java_home.save (The system cannot find the path specified)",
    ],
    ["only a mention", "Reading java_home.save failed"],
    [
      "an owner refusal that names no owner",
      "ERROR Abort due to error: ghidra.util.NotOwnerException: Project is owned by  (HeadlessAnalyzer)  ",
    ],
    [
      "Ghidra's refusal to open an older project",
      "ghidra.util.NotOwnerException: Older projects may only be opened as a View.",
    ],
    [
      "a setting refusal with malformed JSON",
      'java.lang.IllegalArgumentException: REA setting rejected: {"setting":',
    ],
    [
      "a refusal naming a setting no pre-script owns",
      'java.lang.IllegalArgumentException: REA setting rejected: {"setting":"REA_GHIDRA_SEED_FILE","constraint":"x"}',
    ],
    ["no output", ""],
  ])("does not classify %s", (_label, line) => {
    expect(ghidraLauncherFailure("stderr", line)).toBeUndefined();
  });

  it("records the requested program list after Ghidra's refusal marker", () => {
    expect(
      ghidraLauncherFailure(
        "stdout",
        "ERROR Requested project program file(s) not found: target.bin (HeadlessAnalyzer)",
      ),
    ).toMatchObject({
      kind: "missing_program",
      requested: "target.bin (HeadlessAnalyzer)",
    });
  });

  it.each([
    [
      "Ghidra 12.2's headless log line",
      "ERROR Abort due to error: ghidra.util.NotOwnerException: Project is owned by windowsuser (HeadlessAnalyzer)  ",
      "windowsuser",
    ],
    [
      "an exception line without a log suffix",
      "ghidra.util.NotOwnerException: Project is owned by windowsuser",
      "windowsuser",
    ],
    [
      "an owner name with a space",
      "ERROR Abort due to error: ghidra.util.NotOwnerException: Project is owned by Jane Doe (HeadlessAnalyzer)  ",
      "Jane Doe",
    ],
  ])("records the owner from %s", (_label, line, owner) => {
    expect(ghidraLauncherFailure("stdout", line)).toEqual({
      kind: "project_not_owned",
      stream: "stdout",
      line,
      owner,
    });
  });

  it("records the setting a pre-analysis script refused", () => {
    // Ghidra 12.2's headless report line for a refusal thrown by a pre-script.
    const line =
      'ERROR REPORT SCRIPT ERROR:  (HeadlessAnalyzer) java.lang.IllegalArgumentException: REA setting rejected: {"setting":"REA_GHIDRA_DISABLED_ANALYZERS","constraint":"names No Such Analyzer, which is not an analyzer in this Ghidra installation"}';
    expect(ghidraLauncherFailure("stdout", line)).toEqual({
      kind: "setting_rejected",
      stream: "stdout",
      line,
      setting: "REA_GHIDRA_DISABLED_ANALYZERS",
      constraint:
        "names No Such Analyzer, which is not an analyzer in this Ghidra installation",
    });
  });
});
