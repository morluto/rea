import { describe, expect, it } from "vitest";

import { HOPPER_PUBLISHER } from "../domain/hopperPublisher.js";
import { unsupportedLinuxHopperSetupRemediation } from "./LinuxHopper.js";
import { setupInstallFailure } from "./SetupInstallFailure.js";

describe("macOS Hopper setup failure projection", () => {
  it("projects a publisher mismatch onto its own code and recovery", () => {
    const result = setupInstallFailure("publisher_verification_failed");
    expect(result).toMatchObject({
      status: "failed",
      code: "publisher_verification_failed",
    });
    for (const fact of [
      HOPPER_PUBLISHER.bundleIdentifier,
      HOPPER_PUBLISHER.teamIdentifier,
      "HOPPER_LAUNCHER_PATH",
      "rea setup",
    ])
      expect(result.remediation).toContain(fact);
    expect(result.remediation).toMatch(/nothing was copied or launched/i);
  });

  it("keeps a broken bundle distinct from a publisher mismatch", () => {
    const result = setupInstallFailure("bundle");
    expect(result).toMatchObject({ status: "failed", code: "bundle_invalid" });
    expect(result.remediation).toMatch(/bundle/i);
    expect(result.remediation).toMatch(/retry setup/i);
    expect(result.remediation).toMatch(/update REA/i);
  });

  it("keeps a host below the release minimum distinct from an unsupported host", () => {
    const incompatible = setupInstallFailure("incompatible_host_version");
    expect(incompatible).toMatchObject({
      status: "failed",
      code: "incompatible_host_version",
    });
    expect(incompatible.remediation).toContain("HOPPER_LAUNCHER_PATH");
    const unsupported = setupInstallFailure("unsupported_host");
    expect(unsupported.code).toBe("unsupported_host");
    expect(incompatible.remediation).not.toBe(unsupported.remediation);
  });

  it("names the detected Linux host when automated Hopper setup does not apply", () => {
    const distribution = {
      id: "bazzite",
      versionId: "43",
      packageFamily: "rpm",
      architecture: "x64",
      hopperSetupSupported: false,
    } as const;
    const result = setupInstallFailure("unsupported_host", {
      platform: "linux",
      distribution,
    });
    expect(result.code).toBe("unsupported_host");
    expect(result.remediation).toBe(
      unsupportedLinuxHopperSetupRemediation(distribution),
    );
    for (const fact of ["bazzite", "43", "rpm", "x64", "Ubuntu 24.04+"])
      expect(result.remediation).toContain(fact);
  });
});

describe("Linux Hopper launcher digest projection", () => {
  it("keeps the public integrity code without advising a retry", () => {
    const failure = setupInstallFailure("launcher_digest_mismatch", {
      platform: "linux",
    });
    expect(failure.code).toBe("integrity_mismatch");
    expect(failure.remediation).toMatch(/signature verified/u);
    expect(failure.remediation).not.toMatch(/^Retry setup/u);
    expect(failure.remediation).not.toBe(
      setupInstallFailure("integrity", { platform: "linux" }).remediation,
    );
  });
});

describe("Linux package-manager setup failure projection", () => {
  it("quotes the failing command and a sanitized bounded diagnostic", () => {
    const result = setupInstallFailure("authorization_or_package_manager", {
      packageFailure: {
        command: 'pkexec pacman -U "/tmp/hopper package.pkg.tar.xz"',
        exitCode: 1,
        stdout: "",
        stderr: "\u001b[31merror:\u001b[0m package conflict\nrefused",
        outputTruncated: false,
      },
    });
    expect(result).toMatchObject({
      status: "failed",
      code: "authorization_or_package_manager_failed",
    });
    if (result.status !== "failed") throw new Error("expected failure");
    expect(result.remediation).toContain(
      'pkexec pacman -U "/tmp/hopper package.pkg.tar.xz"; exit 1',
    );
    expect(result.remediation).toContain("error: package conflict refused");
    expect(result.remediation).not.toContain("\u001b");
    expect(result.remediation).not.toContain("\n");
  });

  it("preserves the established remediation if no package output exists", () => {
    const result = setupInstallFailure("authorization_or_package_manager");
    expect(result).toMatchObject({
      status: "failed",
      code: "authorization_or_package_manager_failed",
    });
    expect(result.remediation).toMatch(/package.manager/i);
    expect(result.remediation).toMatch(/Linux runtime dependencies/i);
    expect(result.remediation).toContain("rea setup");
  });

  it("keeps truncated package output within its excerpt budget", () => {
    const result = setupInstallFailure("authorization_or_package_manager", {
      packageFailure: {
        command: "pacman -U hopper.pkg.tar.xz",
        exitCode: 1,
        stdout: "",
        stderr: `${"warning ".repeat(100)}final package conflict`,
        outputTruncated: true,
      },
    });
    if (result.status !== "failed") throw new Error("expected failure");
    const excerpt = result.remediation
      .split("its output: ")[1]
      ?.split(" Resolve")[0];
    expect(excerpt).toContain("output truncated");
    expect(excerpt?.length).toBeLessThanOrEqual(400);
  });

  it("names a delivered completion window and tells the user to inspect before retrying", () => {
    const result = setupInstallFailure("authorization_or_package_manager", {
      packageFailure: {
        command:
          "/usr/bin/timeout --foreground --signal=TERM --kill-after=5s 900s pkexec apt-get install -y hopper",
        exitCode: 124,
        stdout: "",
        stderr: "locked",
        outputTruncated: false,
        completionWindow: { timeoutMs: 900_000, signalDelivered: true },
      },
    });
    if (result.status !== "failed") throw new Error("expected failure");
    expect(result.remediation).toContain(
      "A stop signal was sent when the completion window of 15 minutes elapsed.",
    );
    expect(result.remediation).toContain(
      "Inspect the package state and repair it before retrying",
    );
    expect(result.remediation).toContain("exit 124");
  });

  it("says a privileged transaction may still be running when the stop was not delivered", () => {
    const result = setupInstallFailure("authorization_or_package_manager", {
      packageFailure: {
        command:
          "/usr/bin/timeout --foreground --signal=TERM --kill-after=5s 900s pkexec apt-get install -y hopper",
        exitCode: null,
        stdout: "",
        stderr: "",
        outputTruncated: false,
        completionWindow: { timeoutMs: 900_000, signalDelivered: false },
      },
    });
    if (result.status !== "failed") throw new Error("expected failure");
    expect(result.remediation).toContain(
      "The completion window of 15 minutes elapsed. REA could not confirm delivery of a stop signal.",
    );
    expect(result.remediation).toContain("transaction may still be running");
  });

  it("keeps the completion window beside a caller cancellation", () => {
    const result = setupInstallFailure("cancelled", {
      packageFailure: {
        command:
          "/usr/bin/timeout --foreground --signal=TERM --kill-after=5s 900s pkexec apt-get install -y hopper",
        exitCode: 124,
        stdout: "",
        stderr: "timed out",
        outputTruncated: false,
        completionWindow: { timeoutMs: 900_000, signalDelivered: true },
      },
    });
    if (result.status !== "failed") throw new Error("expected failure");
    expect(result.code).toBe("setup_cancelled");
    expect(result.remediation).toContain(
      "A stop signal was sent when the completion window of 15 minutes elapsed.",
    );
    expect(result.remediation).toContain(
      "/usr/bin/timeout --foreground --signal=TERM --kill-after=5s 900s pkexec apt-get install -y hopper",
    );
    expect(result.remediation).toContain("exit 124");
    expect(result.remediation).toContain("timed out");
    expect(result.remediation).toContain(
      "Setup was cancelled. Run rea doctor to inspect the current state before retrying.",
    );
  });

  it("reports a potentially running transaction when forced exit leaves archive use unknown", () => {
    const result = setupInstallFailure("authorization_or_package_manager", {
      packageFailure: {
        command: "/usr/bin/timeout 900s dnf install hopper",
        exitCode: "SIGKILL",
        stdout: "",
        stderr: "configuration in progress",
        outputTruncated: false,
        censusIncomplete: true,
      },
    });
    if (result.status !== "failed") throw new Error("expected failure");
    expect(result.remediation).toContain("transaction may still be running");
    expect(result.remediation).toContain("exit SIGKILL");
    expect(result.remediation).toContain("configuration in progress");
  });
});

it.each([
  ["destination_inspection", "destination_inspection_failed"],
  ["archive_write", "archive_write_failed"],
  ["launcher_inspection", "launcher_inspection_failed"],
] as const)("retains %s as a distinct setup failure", (reason, code) => {
  expect(setupInstallFailure(reason).code).toBe(code);
});
