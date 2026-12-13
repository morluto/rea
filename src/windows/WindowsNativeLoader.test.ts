import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { windowsInspectionDefaults } from "../../tests/fixtures/windowsNativeObservation.js";
import { windowsNativeArtifactFixture } from "../../tests/fixtures/windowsNativeArtifact.js";
import { inspectWindowsNativeReadiness } from "../process/WindowsAuthority.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  loadWindowsNativeAuthority,
  windowsNativeAddonPath,
  windowsNativeArtifactPath,
  windowsNativeFailureRemediation,
  type WindowsNativeLoadHost,
} from "./WindowsNativeLoader.js";

const fixture = (
  capabilities: {
    filesystem?: string;
    protocolStdin?: boolean;
    jobMemoryLimit?: unknown;
    runtimeWriteTransient?: unknown;
    processSample?: unknown;
    nativeUi?: unknown;
    privateBridgeDescriptorAccess?: unknown;
  } = {},
  architecture: "x64" | "arm64" = "x64",
) => {
  const { bytes, manifest } = windowsNativeArtifactFixture(architecture);
  const { filesystem = "NTFS", ...inspectionCapabilities } = capabilities;
  const identity = {
    requestedPath: "D:\\fixture\\runtime",
    finalPath: "\\\\?\\D:\\fixture\\runtime",
    filesystem,
    volumeSerial: "0123456789abcdef",
    fileId: "0123456789abcdef0123456789abcdef",
    size: 0,
    directory: true,
  };
  let loads = 0;
  const requested: string[] = [];
  const host: WindowsNativeLoadHost = {
    platform: "win32",
    architecture,
    nodeApiVersion: "8",
    packageVersion: "1.0.0",
    readManifest: () => manifest,
    readArtifact: (artifact) => {
      requested.push(artifact);
      return bytes;
    },
    loadArtifact: (artifact) => {
      requested.push(artifact);
      loads++;
      return {
        call: () => ({
          ...windowsInspectionDefaults,
          architecture,
          filesystem: identity,
          ...inspectionCapabilities,
        }),
      };
    },
  };
  return { host, manifest, bytes, loads: () => loads, requested };
};

describe("packaged Windows native compatibility", () => {
  it.each(["NTFS", "ReFS"])("admits %s filesystem identities", (filesystem) => {
    const result = loadWindowsNativeAuthority(fixture({ filesystem }).host);
    expect(result).toMatchObject({
      available: true,
      authority: { inspection: { filesystem: { filesystem } } },
    });
  });

  it("rejects an unsupported filesystem identity", () => {
    expect(
      loadWindowsNativeAuthority(fixture({ filesystem: "exFAT" }).host),
    ).toMatchObject({ available: false, failureStage: "inspection" });
  });

  it.each([true, false])(
    "preserves protocol stdin capability %s alongside existing job controls",
    (protocolStdin) => {
      const value = fixture({ protocolStdin });
      expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
        available: true,
        authority: {
          inspection: {
            protocolStdin,
            atomicJobAssignment: true,
            killOnOwnerClose: true,
          },
        },
      });
    },
  );
  it("admits the Job Object memory limit control only as an affirmative observation", () => {
    expect(
      loadWindowsNativeAuthority(fixture({ jobMemoryLimit: true }).host),
    ).toMatchObject({
      available: true,
      authority: { inspection: { jobMemoryLimit: true } },
    });
    // Earlier artifacts omit the control; callers must refuse a limit then.
    const earlier = loadWindowsNativeAuthority(fixture().host);
    if (!earlier.available) throw new Error(earlier.reason);
    expect(earlier.authority.inspection.jobMemoryLimit).toBeUndefined();
    expect(
      loadWindowsNativeAuthority(fixture({ jobMemoryLimit: false }).host)
        .available,
    ).toBe(false);
  });
  it("admits an affirmative transient-write capability alongside existing controls", () => {
    expect(
      loadWindowsNativeAuthority(
        fixture({
          runtimeWriteTransient: true,
          protocolStdin: true,
          jobMemoryLimit: true,
        }).host,
      ),
    ).toMatchObject({
      available: true,
      authority: {
        inspection: {
          runtimeWriteTransient: true,
          protocolStdin: true,
          jobMemoryLimit: true,
          atomicJobAssignment: true,
          killOnOwnerClose: true,
        },
      },
    });
  });
  it("keeps earlier artifacts admitted without claiming transient writes", () => {
    const earlier = loadWindowsNativeAuthority(
      fixture({ protocolStdin: true }).host,
    );
    if (!earlier.available) throw new Error(earlier.reason);
    expect(earlier.authority.inspection.runtimeWriteTransient).toBeUndefined();
    expect(earlier.authority.inspection).toMatchObject({
      protocolStdin: true,
      privateDacl: true,
      atomicJobAssignment: true,
      killOnOwnerClose: true,
    });
  });
  it.each([false, "true", 1, null])(
    "refuses a nonaffirmative transient-write inspection value %j",
    (runtimeWriteTransient) => {
      expect(
        loadWindowsNativeAuthority(fixture({ runtimeWriteTransient }).host),
      ).toMatchObject({
        available: false,
        failureStage: "inspection",
        reason: expect.stringContaining("runtimeWriteTransient"),
      });
    },
  );
  it("admits nativeUi when reported as true and refuses nonaffirmative values", () => {
    const supported = loadWindowsNativeAuthority(
      fixture({ nativeUi: true }).host,
    );
    expect(supported).toMatchObject({
      available: true,
      authority: { inspection: { nativeUi: true } },
    });
    const earlier = loadWindowsNativeAuthority(fixture().host);
    if (!earlier.available) throw new Error(earlier.reason);
    expect(earlier.authority.inspection.nativeUi).toBeUndefined();
    for (const nativeUi of [false, "true", 1, null]) {
      expect(
        loadWindowsNativeAuthority(fixture({ nativeUi }).host),
      ).toMatchObject({
        available: false,
        failureStage: "inspection",
        reason: expect.stringContaining("nativeUi"),
      });
    }
  });
  it("admits processSample when reported as true and refuses nonaffirmative values", () => {
    const supported = loadWindowsNativeAuthority(
      fixture({ processSample: true }).host,
    );
    expect(supported).toMatchObject({
      available: true,
      authority: { inspection: { processSample: true } },
    });
    const earlier = loadWindowsNativeAuthority(fixture().host);
    if (!earlier.available) throw new Error(earlier.reason);
    expect(earlier.authority.inspection.processSample).toBeUndefined();
    for (const processSample of [false, "true", 1, null]) {
      expect(
        loadWindowsNativeAuthority(fixture({ processSample }).host),
      ).toMatchObject({
        available: false,
        failureStage: "inspection",
        reason: expect.stringContaining("processSample"),
      });
    }
  });
  it("loads only after compatibility and digest checks, preserving producer identity", () => {
    const value = fixture();
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: true,
      authority: {
        inspection: { filesystem: { requestedPath: "D:\\fixture\\runtime" } },
      },
    });
    expect(value.loads()).toBe(1);
  });

  it.each([
    [{ platform: "linux" as const }, "host"],
    [{ architecture: "ia32" }, "host"],
    [{ nodeApiVersion: "7" }, "host"],
    [{ nodeApiVersion: undefined }, "host"],
    [{ packageVersion: "2.0.0" }, "artifact"],
  ] as const)(
    "rejects incompatible host metadata before loading: %j",
    (override, failureStage) => {
      const value = fixture();
      expect(
        loadWindowsNativeAuthority({ ...value.host, ...override }),
      ).toMatchObject({ available: false, failureStage });
      expect(value.loads()).toBe(0);
    },
  );

  it("names both versions and the replacement recovery for a stale manifest", () => {
    const value = fixture();
    expect(
      loadWindowsNativeAuthority({ ...value.host, packageVersion: "2.0.0" }),
    ).toEqual({
      available: false,
      failureStage: "artifact",
      reason: `REA Windows native controls are unavailable: Windows native artifact belongs to another REA version: its manifest declares packageVersion "1.0.0" and this REA package is "2.0.0". ${windowsNativeFailureRemediation("artifact")}`,
    });
    expect(value.loads()).toBe(0);
  });

  it("carries the replacement recovery when the manifest cannot be parsed or read", () => {
    const value = fixture();
    for (const cause of [
      new SyntaxError("Unexpected token } in JSON at position 12"),
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    ]) {
      expect(
        loadWindowsNativeAuthority({
          ...value.host,
          readManifest: () => {
            throw cause;
          },
        }),
      ).toMatchObject({
        available: false,
        failureStage: "artifact",
        reason: expect.stringContaining(
          `. ${windowsNativeFailureRemediation("artifact")}`,
        ),
      });
    }
    expect(value.loads()).toBe(0);
  });

  it("refuses an oversized manifest packageVersion without echoing it", () => {
    const value = fixture();
    const result = loadWindowsNativeAuthority({
      ...value.host,
      readManifest: () => ({
        ...value.manifest,
        packageVersion: "9".repeat(100_000),
      }),
    });
    expect(result).toMatchObject({
      available: false,
      failureStage: "artifact",
      reason: expect.stringContaining("invalid packageVersion"),
    });
    if (!result.available) expect(result.reason.length).toBeLessThan(2_000);
    expect(value.loads()).toBe(0);
  });

  it("carries the replacement recovery for an artifact digest mismatch", () => {
    const value = fixture();
    expect(
      loadWindowsNativeAuthority({
        ...value.host,
        readArtifact: () => Buffer.alloc(128),
      }),
    ).toMatchObject({
      available: false,
      failureStage: "artifact",
      reason: expect.stringMatching(
        /SHA-256.*\. Use the published REA package whose bundled native artifact matches this Windows host's architecture/u,
      ),
    });
    expect(value.loads()).toBe(0);
  });

  it("names the absent packaged manifest and matching-version recovery", () => {
    const value = fixture();
    const missing = Object.assign(new Error("file absent"), {
      code: "ENOENT",
    });
    expect(
      loadWindowsNativeAuthority({
        ...value.host,
        readManifest: () => {
          throw missing;
        },
      }),
    ).toMatchObject({
      available: false,
      failureStage: "artifact",
      reason: expect.stringMatching(
        /Missing packaged Windows native file native\/windows\/build\/manifest\.json \(ENOENT\).*native\/windows\/build\/rea-windows-x64\.node.*native\/windows\/README\.md/u,
      ),
    });
    expect(value.loads()).toBe(0);
  });
});

describe("Windows native artifact recovery", () => {
  it("does not present matching package version as sufficient source recovery", () => {
    const value = fixture();
    const result = loadWindowsNativeAuthority({
      ...value.host,
      readManifest: () => {
        throw Object.assign(new Error("file absent"), { code: "ENOENT" });
      },
    });
    expect(result).toMatchObject({
      available: false,
      failureStage: "artifact",
      reason: expect.stringContaining(
        "Matching package version alone is insufficient",
      ),
    });
    expect(result).toMatchObject({
      reason: expect.stringContaining("from this exact source checkout"),
    });
    const readiness = inspectWindowsNativeReadiness("win32", result);
    expect(readiness).toMatchObject({
      failureStage: "artifact",
      code: "runtime_missing",
      remediation: expect.stringContaining(
        "Matching package version alone is insufficient",
      ),
    });
    expect(readiness).toMatchObject({
      remediation: expect.stringContaining("from this exact source checkout"),
    });
    expect(value.loads()).toBe(0);
  });
});

describe("packaged Windows native artifact validation", () => {
  it("rejects tampering even when the original file was a valid PE image", () => {
    const value = fixture();
    value.bytes[127] = 1;
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: false,
      failureStage: "artifact",
      reason: expect.stringContaining("SHA-256"),
    });
    expect(value.loads()).toBe(0);
  });

  it.each(["abiVersion", "nodeApiVersion", "architecture", "artifact"])(
    "rejects invalid manifest %s",
    (key) => {
      const value = fixture();
      expect(
        loadWindowsNativeAuthority({
          ...value.host,
          readManifest: () => ({ ...value.manifest, [key]: "invalid" }),
        }).available,
      ).toBe(false);
      expect(value.loads()).toBe(0);
    },
  );

  it.each([
    { signature: "MZ", offset: 0 },
    { signature: "PE", offset: 64 },
  ])(
    "rejects digest-valid high-bit $signature lookalikes before loading",
    ({ offset }) => {
      const value = fixture();
      value.bytes[offset] = (value.bytes[offset] ?? 0) | 0x80;
      value.manifest.artifactSha256 = createHash("sha256")
        .update(value.bytes)
        .digest("hex");
      expect(loadWindowsNativeAuthority(value.host).available).toBe(false);
      expect(value.loads()).toBe(0);
    },
  );

  it("rejects a digest-valid artifact for another machine", () => {
    const value = fixture();
    value.bytes.writeUInt16LE(0xaa64, 68);
    value.manifest.artifactSha256 = createHash("sha256")
      .update(value.bytes)
      .digest("hex");
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: false,
      reason: expect.stringContaining("PE32+"),
    });
    expect(value.loads()).toBe(0);
  });

  it("preserves host permission failure rather than promoting a partial probe", () => {
    const value = fixture();
    expect(
      loadWindowsNativeAuthority({
        ...value.host,
        loadArtifact: () => ({
          call: () => {
            throw new Error("private DACL: access denied");
          },
        }),
      }),
    ).toMatchObject({
      available: false,
      failureStage: "self-test",
      retryable: true,
      reason: expect.stringContaining("private DACL: access denied"),
    });
  });

  it("explains an OS policy refusal of the verified artifact without file-restore advice", () => {
    const value = fixture();
    const loaded = loadWindowsNativeAuthority({
      ...value.host,
      loadArtifact: () => {
        throw new Error(
          "An Application Control policy has blocked this file.\r\n\\\\?\\C:\\rea\\rea-windows-x64.node",
        );
      },
    });
    expect(loaded).toMatchObject({
      available: false,
      failureStage: "load",
      reason: expect.stringContaining(
        "An Application Control policy has blocked this file.",
      ),
    });
    expect(loaded).not.toHaveProperty("retryable");
    const readiness = inspectWindowsNativeReadiness("win32", loaded);
    expect(readiness).toMatchObject({
      code: "runtime_missing",
      remediation: expect.stringContaining("Smart App Control"),
    });
    expect(readiness).not.toMatchObject({
      remediation: expect.stringContaining("restore native/windows/build"),
    });
  });

  it("describes NTFS and ReFS temporary volumes in self-test remediation", () => {
    expect(windowsNativeFailureRemediation("self-test")).toContain(
      "writable local NTFS/ReFS temporary directory",
    );
  });

  it("requires every inspected native fact", () => {
    const value = fixture();
    const loaded = loadWindowsNativeAuthority({
      ...value.host,
      loadArtifact: () => ({ call: () => ({ privateDacl: true }) }),
    });
    expect(loaded.available).toBe(false);
    expect(loaded).toMatchObject({ failureStage: "inspection" });
    expect(loaded).not.toHaveProperty("retryable");
  });

  it("rejects Windows controls without handle-bound Cutter descriptor access", () => {
    const value = fixture({ privateBridgeDescriptorAccess: undefined });
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: false,
      reason: expect.stringContaining("privateBridgeDescriptorAccess"),
    });
  });
});

describe("system authority cache", () => {
  // Each case starts from an empty module-level cache.
  beforeEach(() => {
    vi.resetModules();
  });
  const systemAuthority = async () =>
    (await import("./WindowsNativeLoader.js")).systemWindowsNativeAuthority;
  const other = {
    platform: HOST_PLATFORM.platform === "win32" ? "linux" : "win32",
    architecture: "x64",
  } as const;

  it("keeps the host result after another host is injected", async () => {
    const authority = await systemAuthority();
    const host = authority();
    const injected = authority(other);
    expect(injected).not.toEqual(host);
    expect(authority()).toEqual(host);
  });

  it("never caches an injected host's result for the host", async () => {
    const authority = await systemAuthority();
    const injected = authority(other);
    const host = authority();
    expect(host).not.toEqual(injected);
    expect(authority()).toEqual(host);
  });
});

describe("packaged Windows native architecture binding", () => {
  it("admits an arm64 host only with its own packaged artifact", () => {
    const value = fixture({}, "arm64");
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: true,
      authority: { inspection: { architecture: "arm64" } },
    });
    expect(value.requested).toEqual([
      "rea-windows-arm64.node",
      "rea-windows-arm64.node",
    ]);
  });

  it.each([
    { architecture: "x64" },
    { artifact: "rea-windows-x64.node" },
    { architecture: "x64", artifact: "rea-windows-x64.node" },
  ])(
    "rejects a manifest declaring another target before reading the artifact: %j",
    (override) => {
      const value = fixture({}, "arm64");
      expect(
        loadWindowsNativeAuthority({
          ...value.host,
          readManifest: () => ({ ...value.manifest, ...override }),
        }),
      ).toMatchObject({
        available: false,
        failureStage: "artifact",
        reason: expect.stringMatching(
          /Windows native artifact manifest has an invalid (?:architecture|artifact)/u,
        ),
      });
      expect(value.requested).toEqual([]);
      expect(value.loads()).toBe(0);
    },
  );

  it("rejects an inspection reporting another architecture", () => {
    const arm64 = fixture({}, "arm64");
    const x64 = fixture();
    expect(
      loadWindowsNativeAuthority({
        ...arm64.host,
        loadArtifact: x64.host.loadArtifact,
      }),
    ).toMatchObject({
      available: false,
      failureStage: "inspection",
      reason: expect.stringContaining("reports x64"),
    });
  });

  it.each([
    ["x64", "arm64", 0xaa64],
    ["arm64", "x64", 0x8664],
  ] as const)(
    "enforces bidirectional cross-architecture rejections and multi-architecture manifest admission on %s hosts",
    (hostArch, otherArch, otherMachine) => {
      const current = fixture({}, hostArch);
      const other = fixture({}, otherArch);

      expect(
        loadWindowsNativeAuthority({
          ...current.host,
          readManifest: () => other.manifest,
        }),
      ).toMatchObject({
        available: false,
        failureStage: "artifact",
        reason: expect.stringContaining("architecture"),
      });
      expect(current.requested).toEqual([]);

      const wrongMachine = fixture({}, hostArch);
      wrongMachine.bytes.writeUInt16LE(otherMachine, 68);
      wrongMachine.manifest.artifactSha256 = createHash("sha256")
        .update(wrongMachine.bytes)
        .digest("hex");
      expect(loadWindowsNativeAuthority(wrongMachine.host)).toMatchObject({
        available: false,
        failureStage: "artifact",
        reason: expect.stringContaining("PE32+"),
      });
      expect(wrongMachine.loads()).toBe(0);

      const multiManifest = {
        ...other.manifest,
        sourceSha256: "a".repeat(64),
        artifacts: {
          [otherArch]: {
            artifact: other.manifest.artifact,
            artifactSha256: other.manifest.artifactSha256,
          },
          [hostArch]: {
            artifact: current.manifest.artifact,
            artifactSha256: current.manifest.artifactSha256,
          },
        },
      };
      expect(
        loadWindowsNativeAuthority({
          ...current.host,
          readManifest: () => multiManifest,
        }),
      ).toMatchObject({
        available: true,
        authority: { inspection: { architecture: hostArch } },
      });
      expect(current.loads()).toBe(1);
    },
  );

  it.each([
    ["x64", "native/windows/build/rea-windows-x64.node"],
    ["arm64", "native/windows/build/rea-windows-arm64.node"],
  ] as const)(
    "resolves relative and absolute packaged addon paths for %s",
    (architecture, relativePath) => {
      expect(windowsNativeArtifactPath(architecture)).toBe(relativePath);
      expect(windowsNativeAddonPath(architecture).replace(/\\/gu, "/")).toMatch(
        new RegExp(`/${relativePath.replace(/\./gu, "\\.")}$`, "u"),
      );
    },
  );
});
