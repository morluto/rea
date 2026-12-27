import { expect, it } from "vitest";

import { describeLaunchFailure, launcherFailureOf } from "./launchFailure.js";

it.each([
  ["ELOOP", "missing"],
  ["ENAMETOOLONG", "missing"],
  ["ENOTDIR", "missing"],
  ["ENOEXEC", "not_executable"],
  ["EFTYPE", "not_executable"],
  ["EISDIR", "not_executable"],
  ["EPERM", "not_executable"],
  ["ENOMEM", "host-exhausted", "memory"],
  ["EMFILE", "host-exhausted", "file-descriptors"],
  ["ENFILE", "host-exhausted", "file-descriptors"],
  ["ETIMEDOUT", "failed"],
  ["toString", "failed"],
] as const)(
  "classifies %s reported by the OS launcher",
  (code, kind, resource?: string) => {
    const cause = Object.assign(new Error("failed"), {
      code,
      syscall: "spawn",
    });
    expect(launcherFailureOf(cause)).toEqual({
      code,
      kind,
      resource,
      executable: undefined,
      syscall: "spawn",
    });
  },
);

it.each([undefined, 1])("ignores a non-string launcher code %j", (code) => {
  const cause = Object.assign(new Error("failed"), { code, syscall: "spawn" });
  expect(launcherFailureOf(cause)).toEqual({
    kind: "failed",
    code: undefined,
    executable: undefined,
    syscall: "spawn",
  });
});

it.each([
  ["ENOENT", { kind: "missing" }, "ENOENT"],
  ["EAGAIN", { kind: "host-exhausted", resource: "processes" }, "EAGAIN"],
  ["E2BIG", { kind: "argument-list" }, "E2BIG"],
  ["EIO", { kind: "failed" }, "EIO from spawn /tool"],
] as const)(
  "attributes %s to the named executable and describes it",
  (code, expected, description) => {
    const failure = launcherFailureOf(
      Object.assign(new Error("failed"), {
        code,
        syscall: "spawn /tool",
        path: "/tool",
      }),
    );
    expect(failure).toEqual({
      ...expected,
      code,
      executable: "/tool",
      syscall: "spawn /tool",
    });
    if (failure === undefined) throw new Error("Expected a launcher failure");
    expect(describeLaunchFailure(failure)).toBe(description);
  },
);

it("does not attribute a spawn failure to a mismatched path", () => {
  const cause = Object.assign(new Error("failed"), {
    code: "ENOENT",
    syscall: "spawn /other",
    path: "/tool",
  });
  expect(launcherFailureOf(cause)).toEqual({
    kind: "missing",
    code: "ENOENT",
    executable: undefined,
    syscall: "spawn /other",
  });
});

it.each([
  [{ code: "EACCES" }, "tool.exe", "not_executable", "EACCES"],
  [
    { code: "ERR_REA_WINDOWS_NATIVE", win32Code: 193 },
    "tool.dll",
    "not_executable",
    "EFTYPE",
  ],
  [
    { code: "ERR_REA_WINDOWS_NATIVE", win32Code: 216 },
    "tool.exe",
    "failed",
    "ERR_REA_WINDOWS_NATIVE",
  ],
] as const)(
  "classifies a Windows executable launch failure %j",
  (fields, name, kind, code) => {
    const executable = "C:\\tools\\" + name;
    const cause = Object.assign(new Error("failed"), fields, {
      constraint: "Create process atomically inside owned Job Object failed",
      requestedPath: executable,
    });
    expect(launcherFailureOf(cause)).toEqual({
      kind,
      code,
      executable,
      syscall: undefined,
    });
  },
);

it.each([
  ["an errno without a launcher", { code: "EPERM" }],
  ["a file read errno", { code: "ENOENT", syscall: "open", path: "/tool" }],
  [
    "a Windows host-control rejection",
    {
      code: "EACCES",
      constraint: "Create owned Job Object failed",
      requestedPath: "C:\\tools\\tool.exe",
    },
  ],
])("does not read %s as a launcher failure", (_, fields) => {
  expect(
    launcherFailureOf(Object.assign(new Error("refused"), fields)),
  ).toBeUndefined();
});
