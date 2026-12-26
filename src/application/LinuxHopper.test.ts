import { createHash } from "node:crypto";
import { writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  hopperSetupSupport,
  installLinuxHopper,
  LINUX_HOPPER_SETUP_HOSTS,
  linuxHopperInstallDisclosure,
  linuxSharedLibrariesAvailable,
  parseLinuxDistribution,
  supportsReaHost,
  unsupportedLinuxHopperSetupRemediation,
  LinuxHopperTemporaryCleanupOwner,
  LinuxHopperTerminalCloseOwner,
  systemLinuxHopperInstallHost,
  type LinuxDistribution,
  type LinuxHopperInstallHost,
  type LinuxHopperLauncherStatus,
  type LinuxPackageInstallFailure,
  type LinuxPackageInstallOutcome,
} from "./LinuxHopper.js";
import type { HopperDownload } from "./HopperDownload.js";
import { err, ok } from "../domain/result.js";
import {
  type LinuxPackageFamily,
  HopperReleaseError,
  type LinuxHopperRelease,
} from "./HopperReleaseFeed.js";
import type { VerifiedLinuxHopperPackage } from "./LinuxHopperPublisher.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import * as boundedOutput from "../process/ExecFileBoundedOutput.js";
import * as nativeCommands from "../process/ExecFileOutput.js";
import { LinuxHopperPythonError } from "./LinuxHopperPython.js";
import * as pythonRuntime from "./LinuxHopperPython.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

class RecordingLinuxHost implements LinuxHopperInstallHost {
  distributionValue: LinuxDistribution | undefined = {
    id: "ubuntu",
    versionId: "24.04",
    packageFamily: "deb",
    hopperSetupSupported: true,
  };
  archive = new Uint8Array([1, 2, 3]);
  installedHold: {
    unfinishedTransaction?: LinuxPackageInstallFailure["unfinishedTransaction"];
    unfinishedDescendants?: LinuxPackageInstallFailure["unfinishedDescendants"];
    censusIncomplete?: true;
  } = {};
  archiveOk = true;
  installSucceeds = true;
  cleanupFails = false;
  signatureValid = true;
  cacheWritable = true;
  verifiedBeforeInstall = false;
  packageFailure: LinuxPackageInstallFailure = {
    command: "pacman -U --noconfirm /tmp/rea test/hopper.arch",
    exitCode: 1,
    stdout: "",
    stderr: "error: failed to prepare transaction",
    outputTruncated: false,
  };
  launcherStatusValue: LinuxHopperLauncherStatus = "ready";
  downloads: string[] = [];
  installed: Array<{ family: LinuxPackageFamily; archive: string }> = [];
  cleaned: string[] = [];

  distribution = (): Promise<LinuxDistribution | undefined> =>
    Promise.resolve(this.distributionValue);
  release = (family: LinuxPackageFamily) =>
    Promise.resolve(ok(releasesFor(new Uint8Array([1, 2, 3]))[family]));
  download = (url: string): Promise<HopperDownload> => {
    this.downloads.push(url);
    return Promise.resolve(
      this.archiveOk
        ? ok(this.archive)
        : err({ url, kind: "http_status", httpStatus: 503 }),
    );
  };
  createTemporaryDirectory = (): Promise<string> =>
    Promise.resolve("/tmp/rea test");
  writeArchive = (): Promise<void> => Promise.resolve();
  verifyArchive = (family: LinuxPackageFamily, release: LinuxHopperRelease) => {
    if (
      createHash("sha1").update(this.archive).digest("hex") !==
      release.file_hash
    )
      return Promise.resolve(
        err(new HopperReleaseError("integrity", "Fixture byte mismatch")),
      );
    if (!this.signatureValid)
      return Promise.resolve(
        err(
          new HopperReleaseError(
            "publisher_verification_failed",
            "Fixture signature rejection",
          ),
        ),
      );
    this.verifiedBeforeInstall = true;
    return Promise.resolve(
      ok({
        family,
        release,
        packageSha256: createHash("sha256").update(this.archive).digest("hex"),
        publicKey: "fixture",
        primaryFingerprint: "0".repeat(40),
        signingFingerprint: "1".repeat(40),
      }),
    );
  };
  retainVerifiedArchive = (_verified: VerifiedLinuxHopperPackage) =>
    Promise.resolve(
      this.cacheWritable
        ? ok(undefined)
        : err(
            new HopperReleaseError(
              "verification_unavailable",
              "Fixture cache permission rejection",
            ),
          ),
    );
  installPackage = (
    family: LinuxPackageFamily,
    archive: string,
    _options?: { readonly signal?: AbortSignal },
  ): Promise<LinuxPackageInstallOutcome> => {
    if (!this.verifiedBeforeInstall)
      throw new Error("Package manager ran before publisher verification");
    this.installed.push({ family, archive });
    const carried = {
      ...(this.installedHold.unfinishedTransaction === undefined
        ? {}
        : {
            unfinishedTransaction: this.installedHold.unfinishedTransaction,
          }),
      ...(this.installedHold.unfinishedDescendants === undefined
        ? {}
        : {
            unfinishedDescendants: this.installedHold.unfinishedDescendants,
          }),
      ...(this.installedHold.censusIncomplete === true
        ? { censusIncomplete: true as const }
        : {}),
    };
    const outcome: LinuxPackageInstallOutcome = this.installSucceeds
      ? { status: "installed", ...carried }
      : { status: "failed", failure: this.packageFailure, ...carried };
    return Promise.resolve(outcome);
  };
  launcherStatus = (): Promise<LinuxHopperLauncherStatus> =>
    Promise.resolve(this.launcherStatusValue);
  cleanup = (path: string): Promise<void> => {
    this.cleaned.push(path);
    return this.cleanupFails
      ? Promise.reject(new Error("temporary path is busy"))
      : Promise.resolve();
  };
}

const TESTED_DISTRIBUTIONS = [
  ['ID=ubuntu\nVERSION_ID="24.04"\n', "deb"],
  ["ID=fedora\nVERSION_ID=41\n", "rpm"],
  ['ID=nobara\nVERSION_ID="44"\nID_LIKE="rhel centos fedora"\n', "rpm"],
  ["ID=arch\n", "arch"],
  ["ID=cachyos\nID_LIKE=arch\n", "arch"],
  ['ID=omarchy\nID_LIKE=arch\nVERSION_ID="4.0.4"\n', "arch"],
] as const;

describe("Linux Hopper host classification", () => {
  it.each(TESTED_DISTRIBUTIONS)(
    "accepts an explicitly supported distribution",
    (document, family) => {
      expect(parseLinuxDistribution(document, "x64")).toMatchObject({
        packageFamily: family,
        hopperSetupSupported: true,
      });
    },
  );

  it.each(TESTED_DISTRIBUTIONS)(
    "keeps the x86_64-only Hopper package off an arm64 host running %s",
    (document, family) => {
      const distribution = parseLinuxDistribution(document, "arm64");
      expect(distribution).toMatchObject({
        packageFamily: family,
        hopperSetupSupported: false,
      });
      expect(supportsReaHost(distribution)).toBe(true);
    },
  );

  it("reports an unreadable macOS version as unknown rather than below the floor", () => {
    const mac = { platform: "darwin", architecture: "arm64" } as const;
    expect(hopperSetupSupport(mac, undefined, undefined)).toEqual({
      supported: false,
      remediation:
        "The macOS version could not be determined. Check /usr/bin/sw_vers -productVersion and rerun doctor.",
    });
    expect(hopperSetupSupport(mac, "Big Sur", undefined)).toEqual({
      supported: false,
      remediation:
        "The macOS version could not be determined. Check /usr/bin/sw_vers -productVersion and rerun doctor.",
    });
    expect(hopperSetupSupport(mac, "11.7", undefined)).toEqual({
      supported: false,
      remediation: "Upgrade to macOS 12 or newer.",
    });
  });

  it("detects unresolved or loader-reported shared libraries", () => {
    expect(
      linuxSharedLibrariesAvailable(
        "libQt6Network.so.6 => not found\nlibc.so.6 => /lib/libc.so.6",
      ),
    ).toBe(false);
    expect(
      linuxSharedLibrariesAvailable(
        "error while loading shared libraries: libQt6Gui.so.6",
      ),
    ).toBe(false);
    expect(
      linuxSharedLibrariesAvailable(
        "libQt6Network.so.6 => /usr/lib/libQt6Network.so.6",
      ),
    ).toBe(true);
  });

  it.each([
    'ID=ubuntu\nVERSION_ID="22.04"\n',
    "ID=fedora\nVERSION_ID=40\n",
    'ID=nobara\nVERSION_ID="43"\nID_LIKE="rhel centos fedora"\n',
    'ID=derivative\nVERSION_ID="44"\nID_LIKE="rhel centos fedora"\n',
    'ID=debian\nVERSION_ID="13"\nID_LIKE=debian\n',
    "ID=manjaro\nID_LIKE=arch\n",
    "ID=garuda\nID_LIKE=arch\n",
    "ID=omarchy\n",
    "ID=omarchy\nID_LIKE=debian\n",
  ])(
    "rejects vendor/version combinations without a tested Hopper installer",
    (document) => {
      expect(parseLinuxDistribution(document, "x64").hopperSetupSupported).toBe(
        false,
      );
    },
  );

  it.each([
    'ID=kali\nVERSION_ID="2026.3"\nID_LIKE=debian\n',
    'ID=debian\nVERSION_ID="13"\nID_LIKE=debian\n',
    'ID=linuxmint\nVERSION_ID="22.1"\nID_LIKE="ubuntu debian"\n',
    "ID=manjaro\nID_LIKE=arch\n",
    "ID=derivative\nID_LIKE='debian'\n",
    "ID='debian'\nVERSION_ID='13'\n",
  ])(
    "hosts REA on a distribution Hopper has no tested package for: %s",
    (document) => {
      const distribution = parseLinuxDistribution(document, "x64");
      expect(distribution.hopperSetupSupported).toBe(false);
      expect(supportsReaHost(distribution)).toBe(true);
    },
  );

  it("names the detected host when automated Hopper setup does not apply", () => {
    const bazzite = parseLinuxDistribution(
      'ID=bazzite\nID_LIKE="fedora"\nVERSION_ID=43\n',
      "x64",
    );
    expect(bazzite).toMatchObject({
      id: "bazzite",
      versionId: "43",
      packageFamily: "rpm",
      architecture: "x64",
      hopperSetupSupported: false,
    });
    const bazziteRemediation = unsupportedLinuxHopperSetupRemediation(bazzite);
    for (const fact of [
      "bazzite",
      "43",
      "rpm",
      "x64",
      LINUX_HOPPER_SETUP_HOSTS,
    ])
      expect(bazziteRemediation).toContain(fact);
    expect(bazziteRemediation).toMatch(/existing supported provider/i);

    const ubuntuArm64 = parseLinuxDistribution(
      'ID=ubuntu\nVERSION_ID="24.04"\n',
      "arm64",
    );
    const ubuntuArm64Remediation =
      unsupportedLinuxHopperSetupRemediation(ubuntuArm64);
    for (const fact of [
      "ubuntu",
      "24.04",
      "deb",
      "arm64",
      LINUX_HOPPER_SETUP_HOSTS,
    ])
      expect(ubuntuArm64Remediation).toContain(fact);
    expect(ubuntuArm64Remediation).toMatch(/existing supported provider/i);

    const nixos = parseLinuxDistribution("ID=nixos\n", "x64");
    const nixosRemediation = unsupportedLinuxHopperSetupRemediation(nixos);
    expect(nixosRemediation).toContain("nixos");
    expect(nixosRemediation).toContain("x64");
    expect(nixosRemediation).not.toContain("undefined");
    expect(nixosRemediation).toContain(LINUX_HOPPER_SETUP_HOSTS);

    const unreadableRemediation =
      unsupportedLinuxHopperSetupRemediation(undefined);
    expect(unreadableRemediation).toMatch(/could not be read/i);
    expect(unreadableRemediation).toContain(LINUX_HOPPER_SETUP_HOSTS);
    expect(unreadableRemediation).toMatch(/existing supported provider/i);
  });

  it.each(["x64", "arm64"] as const)(
    "recognizes NixOS on %s without offering a Hopper package",
    async (architecture) => {
      const host = new RecordingLinuxHost();
      const distribution = parseLinuxDistribution(
        'ID="nixos"\nVERSION_ID="26.05"\n',
        architecture,
      );
      host.distributionValue = distribution;
      const release = vi.spyOn(host, "release");
      expect(supportsReaHost(distribution)).toBe(true);
      expect(distribution.packageFamily).toBeUndefined();
      expect(await installFixture(host)).toMatchObject({
        status: "failed",
        reason: "unsupported_host",
        distribution,
      });
      expect(release).not.toHaveBeenCalled();
      expect(host.downloads).toEqual([]);
      expect(host.installed).toEqual([]);
    },
  );

  it("withholds host support from unknown distributions", () => {
    expect(
      supportsReaHost(
        parseLinuxDistribution("ID=unknown\nID_LIKE=nixos\n", "x64"),
      ),
    ).toBe(false);
    expect(supportsReaHost(undefined)).toBe(false);
  });
});

describe("Linux Hopper installation", () => {
  it.each([
    ["deb", "apt-get", ["xvfb", "xauth", "python3", "libx11-6", "libxtst6"]],
    [
      "rpm",
      "dnf",
      [
        "xorg-x11-server-Xvfb",
        "xorg-x11-xauth",
        "python3",
        "libX11",
        "libXtst",
      ],
    ],
    [
      "arch",
      "pacman",
      ["xorg-server-xvfb", "xorg-xauth", "python", "libx11", "libxtst"],
    ],
  ] as const)(
    "selects the %s native package manager and dependencies",
    (family, executable, packages) => {
      const root = linuxHopperInstallDisclosure(family, true).commands;
      const nonRoot = linuxHopperInstallDisclosure(family, false).commands;
      expect(
        root.some((command) =>
          command.startsWith(
            `/usr/bin/timeout --signal=TERM --kill-after=5s 900s ${executable} `,
          ),
        ),
      ).toBe(true);
      for (const dependency of packages)
        expect(
          root.some((command) => command.split(" ").includes(dependency)),
        ).toBe(true);
      expect(
        nonRoot.some(
          (command) =>
            command.includes("script -q -e -c") &&
            command.includes("pkexec") &&
            command.includes(`${executable}`) &&
            command.includes(`verified-hopper.${family}`) &&
            command.includes("--foreground"),
        ),
      ).toBe(true);
    },
  );

  it.each([true, false])(
    "keeps installed apt dependencies at their versions while Hopper may upgrade (root: %s)",
    (isRoot) => {
      const commands = linuxHopperInstallDisclosure(
        "deb",
        isRoot,
      ).commands.slice(0, 2);
      expect(commands[0]).toContain("apt-get");
      expect(commands[0]).toContain("--no-upgrade");
      expect(commands[0]).toContain("xvfb");
      expect(commands[1]).toContain("verified-hopper.deb");
      if (isRoot)
        expect(commands).toEqual([
          "/usr/bin/timeout --signal=TERM --kill-after=5s 900s apt-get install -y --no-upgrade xvfb xauth python3 libx11-6 libxtst6",
          '/usr/bin/timeout --signal=TERM --kill-after=5s 900s apt-get install -y "<verified-hopper.deb>"',
        ]);
      else
        for (const command of commands) {
          expect(command).toContain("script -q -e -c");
          expect(command).toContain("pkexec");
          expect(command).toContain("apt-get");
          expect(command).toContain("--foreground");
        }
    },
  );
});

describe("Linux Hopper package installation", () => {
  it("keeps runtime inspection failure distinct from package-manager failure and cleans the archive", async () => {
    const host = new RecordingLinuxHost();
    const failure = new pythonRuntime.LinuxHopperPythonError(
      "configuration_unknown",
      "Fixture unknown runtime",
    );
    host.installPackage = async () => ({
      status: "runtime_unavailable",
      failure,
    });
    expect(await installLinuxHopper(host)).toMatchObject({
      status: "failed",
      reason: "runtime_dependencies",
      pythonRuntimeFailure: failure,
    });
    expect(host.cleaned).toEqual(["/tmp/rea test"]);
  });

  it.each(["deb", "rpm", "arch"] as const)(
    "downloads, verifies, installs, reads back, and cleans a %s package",
    async (family) => {
      const host = new RecordingLinuxHost();
      host.distributionValue = {
        id: family,
        packageFamily: family,
        hopperSetupSupported: true,
      };
      const result = await installFixture(host);
      expect(result).toEqual({
        status: "installed",
        launcherPath: "/opt/hopper/bin/Hopper",
      });
      expect(host.installed).toEqual([
        { family, archive: `/tmp/rea test/hopper.${family}` },
      ]);
      expect(host.cleaned).toEqual(["/tmp/rea test"]);
    },
  );
});

describe("Linux Hopper installation failure classification", () => {
  it.each([
    ["signatureValid", "publisher_verification_failed"],
    ["cacheWritable", "verification_unavailable"],
  ] as const)(
    "stops before privileged installation when %s fails",
    async (field, reason) => {
      const host = new RecordingLinuxHost();
      host[field] = false;
      expect(await installFixture(host)).toMatchObject({
        status: "failed",
        reason,
        verificationFailure: { reason, message: expect.any(String) },
      });
      expect(host.installed).toEqual([]);
      expect(host.cleaned).toEqual(["/tmp/rea test"]);
    },
  );
  it.each([
    ["unsupported host", "unsupported_host"],
    ["package request failure", "download"],
    ["checksum mismatch", "integrity"],
    ["package manager failure", "authorization_or_package_manager"],
    ["missing launcher", "launcher_missing"],
    ["missing runtime", "runtime_dependencies"],
    ["unsupported build", "unsupported_hopper_build"],
  ] as const)("classifies %s", async (scenario, reason) => {
    const host = new RecordingLinuxHost();
    if (scenario === "unsupported host")
      host.distributionValue = {
        id: "debian",
        packageFamily: "deb",
        hopperSetupSupported: false,
      };
    if (scenario === "package request failure") host.archiveOk = false;
    if (scenario === "checksum mismatch") host.archive = new Uint8Array([9]);
    if (scenario === "package manager failure") host.installSucceeds = false;
    if (scenario === "missing launcher") host.launcherStatusValue = "missing";
    if (scenario === "missing runtime")
      host.launcherStatusValue = "runtime_dependencies";
    if (scenario === "unsupported build")
      host.launcherStatusValue = "unsupported_hopper_build";
    expect(await installFixture(host)).toMatchObject({
      status: "failed",
      reason,
      ...(scenario === "unsupported host"
        ? { distribution: host.distributionValue }
        : {}),
      ...(scenario === "package manager failure"
        ? { packageFailure: host.packageFailure }
        : {}),
      ...(scenario === "package request failure"
        ? {
            download: {
              request: "package",
              url: host.downloads[0],
              kind: "http_status",
              httpStatus: 503,
            },
          }
        : {}),
    });
    if (scenario === "package request failure")
      expect(host.cleaned).toEqual([]);
    if (host.installed.length > 0)
      expect(host.cleaned).toEqual(["/tmp/rea test"]);
  });
});

describe("Linux Hopper cleanup and failure details", () => {
  it("preserves a publisher descriptor cleanup failure during launcher status inspection", async () => {
    const directory = await createTestTempDirectory("rea-hopper-status-");
    const launcher = join(directory, "Hopper");
    await writeFile(launcher, "fixture launcher");
    const host = systemLinuxHopperInstallHost(
      {
        ...process.env,
        HOME: directory,
        XDG_CACHE_HOME: join(directory, "cache"),
      },
      async () => undefined,
    );
    const command = vi
      .spyOn(nativeCommands, "execFileOutput")
      .mockResolvedValue({
        stdout: "libc.so.6 => /lib/libc.so.6",
        stderr: "",
        stdoutBytes: Buffer.byteLength("libc.so.6 => /lib/libc.so.6"),
        stderrBytes: 0,
      });
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockRejectedValue(new Error("Fixture descriptor close unavailable"));
    try {
      await expect(host.launcherStatus(launcher, "0".repeat(64))).resolves.toBe(
        "cleanup_failed",
      );
    } finally {
      close.mockRestore();
      command.mockRestore();
      await host.close?.();
    }
  });

  it("preserves the failing package-manager command and its output", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      command: "pkexec pacman -U --noconfirm /tmp/rea test/hopper.arch",
      exitCode: 1,
      stdout: "loading packages...",
      stderr:
        "\u001b[31merror: unresolvable package conflicts detected\u001b[0m",
      outputTruncated: false,
    };
    expect(await installFixture(host)).toEqual({
      status: "failed",
      reason: "authorization_or_package_manager",
      packageFailure: host.packageFailure,
    });
    expect(host.cleaned).toEqual(["/tmp/rea test"]);
  });

  it("keeps the staging directory when the package stop was not delivered", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      exitCode: null,
      completionWindow: { timeoutMs: 900_000, signalDelivered: false },
      unfinishedTransaction: { pid: 4242, startTime: "100" },
    };
    expect(await installFixture(host)).toMatchObject({
      status: "failed",
      reason: "authorization_or_package_manager",
      cleanupFailure: {
        path: "/tmp/rea test",
        reason:
          "The package transaction may still be running and can still read this directory.",
        retainUntil: "transaction-exit",
        transaction: { pid: 4242, startTime: "100" },
      },
    });
    expect(host.cleaned).toEqual([]);
  });

  it("removes the staging directory when an undelivered stop has no live transaction", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      exitCode: null,
      completionWindow: { timeoutMs: 900_000, signalDelivered: false },
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      reason: "authorization_or_package_manager",
    });
    expect(result).not.toHaveProperty("cleanupFailure");
    expect(host.cleaned).toEqual(["/tmp/rea test"]);
  });

  it("keeps the staging directory when the stop census is incomplete", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      exitCode: null,
      completionWindow: { timeoutMs: 900_000, signalDelivered: false },
      censusIncomplete: true,
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        censusIncomplete: true,
      },
    });
    if (result.status === "failed")
      expect(result.cleanupFailure).not.toHaveProperty("transaction");
    expect(host.cleaned).toEqual([]);
  });

  it("keeps an incomplete census with the recorded leader", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      exitCode: null,
      completionWindow: { timeoutMs: 900_000, signalDelivered: false },
      unfinishedTransaction: { pid: 4242, startTime: "100" },
      censusIncomplete: true,
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        transaction: { pid: 4242, startTime: "100" },
        censusIncomplete: true,
      },
    });
    expect(host.cleaned).toEqual([]);
  });

  it("keeps the staging directory when a successful install still has a descendant", async () => {
    const host = new RecordingLinuxHost();
    host.installedHold = {
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
      censusIncomplete: true,
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "installed",
      launcherPath: "/opt/hopper/bin/Hopper",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        descendants: [{ pid: 4242, startTime: "100" }],
        censusIncomplete: true,
      },
    });
    expect(host.cleaned).toEqual([]);
  });

  it("keeps the staging directory when cancellation follows a recorded reader", async () => {
    const host = new RecordingLinuxHost();
    const cause = new Error("caller cancelled after the archive command");
    host.installPackage = () =>
      Promise.resolve({
        status: "cancelled",
        cause,
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
      });
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      reason: "cancelled",
      cancellationReason: cause,
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        descendants: [{ pid: 4242, startTime: "100" }],
      },
    });
    expect(host.cleaned).toEqual([]);
  });

  it("keeps a reported reader when the completion window was delivered", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      exitCode: 124,
      completionWindow: { timeoutMs: 900_000, signalDelivered: true },
      censusIncomplete: true,
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        descendants: [{ pid: 4242, startTime: "100" }],
        censusIncomplete: true,
      },
    });
    expect(host.cleaned).toEqual([]);
  });

  it("keeps an earlier reader when a later stop was delivered", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      completionWindow: { timeoutMs: 900_000, signalDelivered: true },
    };
    host.installedHold = {
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      reason: "authorization_or_package_manager",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        descendants: [{ pid: 4242, startTime: "100" }],
      },
    });
    expect(host.cleaned).toEqual([]);
  });

  it("keeps the staging directory when runtime inspection fails after a recorded reader", async () => {
    const host = new RecordingLinuxHost();
    host.installPackage = () =>
      Promise.resolve({
        status: "runtime_unavailable",
        failure: new LinuxHopperPythonError(
          "query_failed",
          "Fixture interpreter unavailable",
        ),
        unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
      });
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      reason: "runtime_dependencies",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        descendants: [{ pid: 4242, startTime: "100" }],
      },
    });
    expect(host.cleaned).toEqual([]);
  });

  it("keeps the staging directory while a recorded worker remains", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      exitCode: null,
      completionWindow: { timeoutMs: 900_000, signalDelivered: false },
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        descendants: [{ pid: 4242, startTime: "100" }],
      },
    });
    if (result.status === "failed") {
      expect(result.cleanupFailure).not.toHaveProperty("transaction");
      expect(result.cleanupFailure).not.toHaveProperty("censusIncomplete");
    }
    expect(host.cleaned).toEqual([]);
  });

  it("keeps the staging directory when the leader exited and a descendant remains", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.packageFailure = {
      ...host.packageFailure,
      exitCode: 7,
      censusIncomplete: true,
      unfinishedDescendants: [{ pid: 4242, startTime: "100" }],
    };
    const result = await installFixture(host);
    expect(result).toMatchObject({
      status: "failed",
      cleanupFailure: {
        path: "/tmp/rea test",
        retainUntil: "transaction-exit",
        descendants: [{ pid: 4242, startTime: "100" }],
        censusIncomplete: true,
      },
    });
    if (result.status === "failed")
      expect(result.cleanupFailure).not.toHaveProperty("transaction");
    expect(host.cleaned).toEqual([]);
  });

  it("preserves a successful install result when temporary cleanup fails", async () => {
    const host = new RecordingLinuxHost();
    host.cleanupFails = true;
    expect(await installFixture(host)).toEqual({
      status: "installed",
      launcherPath: "/opt/hopper/bin/Hopper",
      cleanupFailure: {
        path: "/tmp/rea test",
        reason: "temporary path is busy",
      },
    });
  });

  it("preserves an install failure when temporary cleanup also fails", async () => {
    const host = new RecordingLinuxHost();
    host.installSucceeds = false;
    host.cleanupFails = true;
    expect(await installFixture(host)).toMatchObject({
      status: "failed",
      reason: "authorization_or_package_manager",
      packageFailure: host.packageFailure,
      cleanupFailure: {
        path: "/tmp/rea test",
        reason: "temporary path is busy",
      },
    });
  });
});

describe("Linux Hopper cancellation", () => {
  it("cancels before network or mutation", async () => {
    const host = new RecordingLinuxHost();
    const controller = new AbortController();
    controller.abort();
    expect(
      await installLinuxHopper(host, { signal: controller.signal }),
    ).toEqual({
      status: "failed",
      reason: "cancelled",
      cancellationReason: controller.signal.reason,
    });
    expect(host.downloads).toEqual([]);
    expect(host.installed).toEqual([]);
  });

  it("forwards cancellation to package stages and retains its original cause through cleanup", async () => {
    const host = new RecordingLinuxHost();
    const controller = new AbortController();
    const cause = new Error("caller cancelled between package transactions");
    host.installPackage = async (_family, _archive, options) => {
      expect(options?.signal).toBe(controller.signal);
      expect(host.verifiedBeforeInstall).toBe(true);
      controller.abort(cause);
      return { status: "cancelled", cause };
    };
    const result = await installLinuxHopper(host, {
      signal: controller.signal,
    });
    expect(result).toMatchObject({ status: "failed", reason: "cancelled" });
    if (result.status === "failed")
      expect(result.cancellationReason).toBe(cause);
    expect(host.cleaned).toEqual(["/tmp/rea test"]);
  });
});

describe("Linux Hopper temporary cleanup ownership", () => {
  it("retains a failed cleanup for a later successful retry", async () => {
    const owner = new LinuxHopperTemporaryCleanupOwner();
    owner.retain({ path: "/tmp/rea-hopper", reason: "busy" });
    let attempts = 0;

    expect(
      await owner.retry(async () => {
        attempts += 1;
        throw new Error("still busy");
      }),
    ).toMatchObject({
      reason: expect.stringContaining("/tmp/rea-hopper"),
      resources: ["/tmp/rea-hopper"],
    });
    expect(
      await owner.retry(async () => {
        attempts += 1;
      }),
    ).toBeUndefined();
    expect(attempts).toBe(2);
  });

  it("does not remove a directory a package transaction may still read", async () => {
    const owner = new LinuxHopperTemporaryCleanupOwner();
    const reason =
      "The package transaction may still be running and can still read this directory.";
    owner.retain({
      path: "/tmp/rea-hopper",
      reason,
      retainUntil: "transaction-exit",
    });
    let attempts = 0;
    const report = await owner.retry(async () => {
      attempts += 1;
    });
    expect(report).toMatchObject({
      resources: ["/tmp/rea-hopper"],
    });
    expect(report?.reason).toContain(reason);
    expect(
      await owner.retry(async () => {
        attempts += 1;
      }),
    ).toMatchObject({ resources: ["/tmp/rea-hopper"] });
    expect(attempts).toBe(0);
  });

  it("removes the directory after the recorded transaction exits", async () => {
    const owner = new LinuxHopperTemporaryCleanupOwner();
    const states = ["running", "exited"] as const;
    let index = 0;
    owner.retain({
      path: "/tmp/rea-hopper",
      reason:
        "The package transaction may still be running and can still read this directory.",
      retainUntil: "transaction-exit",
      transaction: { pid: 4242, startTime: "100" },
    });
    let attempts = 0;
    const liveness = () => states[index++] ?? "exited";
    expect(
      await owner.retry(async () => {
        attempts += 1;
      }, liveness),
    ).toMatchObject({ resources: ["/tmp/rea-hopper"] });
    expect(attempts).toBe(0);
    expect(
      await owner.retry(async () => {
        attempts += 1;
      }, liveness),
    ).toBeUndefined();
    expect(attempts).toBe(1);
  });

  it("removes the directory after a recorded descendant exits", async () => {
    const owner = new LinuxHopperTemporaryCleanupOwner();
    const states = ["running", "exited"] as const;
    let index = 0;
    owner.retain({
      path: "/tmp/rea-hopper",
      reason:
        "The package transaction may still be running and can still read this directory.",
      retainUntil: "transaction-exit",
      descendants: [{ pid: 4242, startTime: "100" }],
    });
    let attempts = 0;
    const liveness = () => states[index++] ?? "exited";
    expect(
      await owner.retry(async () => {
        attempts += 1;
      }, liveness),
    ).toMatchObject({ resources: ["/tmp/rea-hopper"] });
    expect(attempts).toBe(0);
    expect(
      await owner.retry(async () => {
        attempts += 1;
      }, liveness),
    ).toBeUndefined();
    expect(attempts).toBe(1);
  });

  it("keeps the directory after the recorded leader exits when the census was incomplete", async () => {
    const owner = new LinuxHopperTemporaryCleanupOwner();
    owner.retain({
      path: "/tmp/rea-hopper",
      reason:
        "The package transaction may still be running and can still read this directory.",
      retainUntil: "transaction-exit",
      transaction: { pid: 4242, startTime: "100" },
      censusIncomplete: true,
    });
    let attempts = 0;
    expect(
      await owner.retry(
        async () => {
          attempts += 1;
        },
        () => "exited",
      ),
    ).toMatchObject({ resources: ["/tmp/rea-hopper"] });
    expect(attempts).toBe(0);
  });

  it("retries a caller terminal close and keeps the handle when it fails again", async () => {
    const cause = new Error("tty busy");
    let attempts = 0;
    const handle = new OwnedFileHandle({
      fd: 4,
      close: async () => {
        attempts += 1;
        if (attempts === 1) throw cause;
      },
    } as FileHandle);
    const owner = new LinuxHopperTerminalCloseOwner();
    owner.retain([{ handle, cause }]);
    expect(await owner.retry()).toEqual({
      reason: "The caller terminal stayed open: tty busy",
      resources: ["/dev/tty"],
    });
    expect(await owner.retry()).toBeUndefined();
    expect(attempts).toBe(2);
  });

  it("restores caller terminal echo before closing a retained handle", async () => {
    const restore = vi
      .spyOn(boundedOutput, "restoreTerminalMode")
      .mockResolvedValue(undefined);
    const handle = new OwnedFileHandle({
      fd: 4,
      close: async () => undefined,
    } as FileHandle);
    const owner = new LinuxHopperTerminalCloseOwner();
    owner.retain([
      {
        handle,
        cause: new Error("Could not restore the caller terminal"),
        restore: "saved-mode",
      },
    ]);
    try {
      expect(await owner.retry()).toBeUndefined();
      expect(restore).toHaveBeenCalledWith(4, "saved-mode");
    } finally {
      restore.mockRestore();
    }
  });
});

function releasesFor(
  bytes: Uint8Array,
): Record<LinuxPackageFamily, LinuxHopperRelease> {
  const release = (extension: string) => ({
    version: "future-fixture",
    filename: `https://www.hopperapp.com:443/downloader/public/Hopper-future-fixture-Linux-demo.${extension}`,
    file_length: String(bytes.byteLength),
    file_hash: createHash("sha1").update(bytes).digest("hex"),
    main_exe_hash: "0".repeat(64),
    signature: "AQ==",
    public: "1" as const,
    beta: "0" as const,
  });
  return {
    deb: release("deb"),
    rpm: release("rpm"),
    arch: release("pkg.tar.xz"),
  };
}

const installFixture = (host: RecordingLinuxHost) => installLinuxHopper(host);

it("retains archive staging failure after download and cleans the owned temporary directory", async () => {
  const host = new RecordingLinuxHost();
  host.writeArchive = async () => {
    throw Object.assign(new Error("archive write denied"), { code: "EACCES" });
  };
  expect(await installLinuxHopper(host)).toMatchObject({
    status: "failed",
    reason: "archive_write",
    operationFailure: {
      operation: "archive_write",
      path: "/tmp/rea test/hopper.deb",
      systemCode: "EACCES",
      detail: "archive write denied",
    },
  });
  expect(host.downloads).toHaveLength(1);
  expect(host.installed).toEqual([]);
  expect(host.cleaned).toEqual(["/tmp/rea test"]);
});

it("keeps an installed launcher inspection failure distinct from confirmed absence", async () => {
  const host = new RecordingLinuxHost();
  host.launcherStatusValue = {
    status: "inspection_failed",
    operation: "hash",
    path: "/opt/hopper/bin/Hopper",
    detail: "read denied",
    systemCode: "EACCES",
  };
  expect(await installLinuxHopper(host)).toMatchObject({
    status: "failed",
    reason: "launcher_inspection",
    operationFailure: { operation: "hash", systemCode: "EACCES" },
  });
  host.launcherStatusValue = "missing";
  const close = {
    handle: new OwnedFileHandle({
      fd: 4,
      close: async () => undefined,
    } as FileHandle),
    cause: new Error("tty busy"),
  };
  host.installPackage = async () => ({
    status: "installed",
    terminalCloses: [close],
  });
  expect(await installLinuxHopper(host)).toMatchObject({
    status: "failed",
    reason: "launcher_missing",
    terminalCloses: [close],
  });
  host.installPackage = async () => ({ status: "installed" });
  expect(await installLinuxHopper(host)).toMatchObject({
    status: "failed",
    reason: "launcher_missing",
  });
});

it("reports missing ldd as unresolved launcher inspection while retaining actual absence", async () => {
  const root = await createTestTempDirectory(
    "rea-hopper-inspection-diagnostic-",
  );
  const launcher = join(root, "inert-launcher");
  await writeFile(launcher, "inert fixture; never executed");
  const host = systemLinuxHopperInstallHost(
    { PATH: root },
    async () => undefined,
  );
  try {
    expect(await host.launcherStatus(launcher, "0".repeat(64))).toMatchObject({
      status: "inspection_failed",
      operation: "dependencies",
      path: launcher,
      systemCode: "ENOENT",
    });
    expect(
      await host.launcherStatus(join(root, "absent"), "0".repeat(64)),
    ).toBe("missing");
  } finally {
    await host.close?.();
  }
});

it.each(["physical", "abort-name", "caller", "node-wrapper"] as const)(
  "attributes a rejected archive write through cleanup (%s)",
  async (kind) => {
    const host = new RecordingLinuxHost();
    const controller = new AbortController();
    const reason = { caller: "stop during archive write" };
    const physical = Object.assign(new Error("archive write denied"), {
      code: "EACCES",
      name: kind === "abort-name" ? "AbortError" : "Error",
    });
    const wrapped = Object.assign(
      new Error("operation aborted", { cause: reason }),
      {
        name: "AbortError",
        code: "ABORT_ERR",
      },
    );
    host.writeArchive = async () => {
      controller.abort(reason);
      throw kind === "caller"
        ? reason
        : kind === "node-wrapper"
          ? wrapped
          : physical;
    };
    host.cleanupFails = true;
    const result = await installLinuxHopper(host, {
      signal: controller.signal,
    });
    const cancelled = kind === "caller" || kind === "node-wrapper";
    expect(result).toMatchObject({
      status: "failed",
      reason: cancelled ? "cancelled" : "archive_write",
      cleanupFailure: {
        path: "/tmp/rea test",
        reason: "temporary path is busy",
      },
    });
    if (result.status !== "failed") throw new Error("Expected failed write");
    if (cancelled) expect(result.cancellationReason).toBe(reason);
    else
      expect(result.operationFailure).toMatchObject({
        operation: "archive_write",
        systemCode: "EACCES",
        detail: physical.message,
      });
    expect(host.installed).toEqual([]);
    expect(host.cleaned).toEqual(["/tmp/rea test"]);
  },
);

it("preserves the package producer's cancellation when a later caller reason differs", async () => {
  const host = new RecordingLinuxHost();
  const controller = new AbortController();
  const producerReason = { producer: "package operation cancelled" };
  host.installPackage = async () => {
    controller.abort({ caller: "later stop" });
    return { status: "cancelled", cause: producerReason };
  };
  const result = await installLinuxHopper(host, { signal: controller.signal });
  expect(result).toMatchObject({ status: "failed", reason: "cancelled" });
  if (result.status !== "failed") throw new Error("Expected cancellation");
  expect(result.cancellationReason).toBe(producerReason);
  expect(host.cleaned).toEqual(["/tmp/rea test"]);
});
