import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { windowsInspectionDefaults } from "../../tests/fixtures/windowsNativeObservation.js";
import { windowsNativeArtifactFixture } from "../../tests/fixtures/windowsNativeArtifact.js";
import { inspectWindowsNativeReadiness } from "../process/WindowsAuthority.js";
import { WindowsNativeProjectionError } from "./WindowsNativeProjection.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  loadWindowsNativeAuthority,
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
    configPathOwnership?: unknown;
    nativeUi?: unknown;
    runtimeKeepFiles?: unknown;
    privateBridgeDescriptorAccess?: unknown;
  } = {},
) => {
  const { bytes, manifest } = windowsNativeArtifactFixture();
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
  const imagePath = "C:\\Temp\\rea-native-fixture\\rea-windows-x64.node";
  const calls: { operation: string; arguments_: readonly unknown[] }[] = [];
  const behavior: {
    image: Buffer;
    verify?: () => unknown;
    openedFileId?: string;
    read?: () => unknown;
    inspected: Record<string, unknown>;
  } = {
    image: bytes,
    inspected: {
      ...windowsInspectionDefaults,
      filesystem: identity,
      loadedImageBinding: true,
      ...inspectionCapabilities,
    },
  };
  const projected: Buffer[] = [];
  const loadedPaths: string[] = [];
  const handle = { kind: "image" };
  const host: WindowsNativeLoadHost = {
    platform: "win32",
    architecture: "x64",
    nodeApiVersion: "8",
    packageVersion: "1.0.0",
    readManifest: () => manifest,
    readArtifact: () => bytes,
    projectArtifact: (artifact) => {
      projected.push(artifact);
      return imagePath;
    },
    loadArtifact: (path) => {
      loads++;
      loadedPaths.push(path);
      return {
        call: (operation: string, arguments_: readonly unknown[]) => {
          calls.push({ operation, arguments_ });
          if (operation === "inspect") return behavior.inspected;
          if (operation === "loaded_image_verify")
            return (
              behavior.verify?.() ?? {
                ...identity,
                requestedPath: imagePath,
                directory: false,
                size: behavior.image.length,
              }
            );
          if (operation === "open")
            return {
              ...identity,
              requestedPath: imagePath,
              directory: false,
              size: behavior.image.length,
              fileId: behavior.openedFileId ?? identity.fileId,
              handle,
            };
          if (operation === "read") {
            const [, offset, length] = arguments_ as [unknown, number, number];
            return (
              behavior.read?.() ??
              behavior.image.subarray(offset, offset + length)
            );
          }
          return null;
        },
      };
    },
  };
  return {
    host,
    manifest,
    bytes,
    loads: () => loads,
    calls,
    behavior,
    projected,
    loadedPaths,
    imagePath,
    handle,
  };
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
  it("admits configPathOwnership when reported as true and refuses nonaffirmative values", () => {
    const supported = loadWindowsNativeAuthority(
      fixture({ configPathOwnership: true }).host,
    );
    expect(supported).toMatchObject({
      available: true,
      authority: { inspection: { configPathOwnership: true } },
    });
    const earlier = loadWindowsNativeAuthority(fixture().host);
    if (!earlier.available) throw new Error(earlier.reason);
    expect(earlier.authority.inspection.configPathOwnership).toBeUndefined();
    for (const configPathOwnership of [false, "true", 1, null]) {
      expect(
        loadWindowsNativeAuthority(fixture({ configPathOwnership }).host),
      ).toMatchObject({
        available: false,
        failureStage: "inspection",
        reason: expect.stringContaining("configPathOwnership"),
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
    [{ architecture: "arm64" }, "host"],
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
        reason: expect.stringMatching(
          /\. Use the matching published Windows x64 REA package\./u,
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
        /SHA-256.*\. Use the matching published Windows x64 REA package\./u,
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

describe("Windows native keep-files inspection", () => {
  it("admits an affirmative keep-files capability and keeps earlier artifacts admitted without it", () => {
    expect(
      loadWindowsNativeAuthority(
        fixture({ runtimeKeepFiles: true, protocolStdin: true }).host,
      ),
    ).toMatchObject({
      available: true,
      authority: { inspection: { runtimeKeepFiles: true } },
    });
    const earlier = loadWindowsNativeAuthority(
      fixture({ protocolStdin: true }).host,
    );
    if (!earlier.available) throw new Error(earlier.reason);
    expect(earlier.authority.inspection.runtimeKeepFiles).toBeUndefined();
  });
  it.each([false, "true", 1, null])(
    "refuses a nonaffirmative keep-files inspection value %j",
    (runtimeKeepFiles) => {
      expect(
        loadWindowsNativeAuthority(fixture({ runtimeKeepFiles }).host),
      ).toMatchObject({
        available: false,
        failureStage: "inspection",
        reason: expect.stringContaining("runtimeKeepFiles"),
      });
    },
  );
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

describe("loaded image binding", () => {
  it("loads the projected path for the validated bytes and exposes it", () => {
    const value = fixture();
    const result = loadWindowsNativeAuthority(value.host);
    expect(value.projected).toEqual([value.bytes]);
    expect(value.loadedPaths).toEqual([value.imagePath]);
    expect(result).toMatchObject({
      available: true,
      authority: {
        imagePath: value.imagePath,
        imageIdentity: {
          volumeSerial: "0123456789abcdef",
          fileId: "0123456789abcdef0123456789abcdef",
        },
      },
    });
    expect(value.calls.map(({ operation }) => operation)).toEqual([
      "inspect",
      "loaded_image_verify",
      "open",
      "read",
      "close",
    ]);
    expect(value.calls[1]?.arguments_).toEqual([value.imagePath]);
  });

  it("fails at the artifact stage without loading when projection throws", () => {
    const value = fixture();
    expect(
      loadWindowsNativeAuthority({
        ...value.host,
        projectArtifact: () => {
          throw new Error("temp directory is read-only");
        },
      }),
    ).toMatchObject({
      available: false,
      failureStage: "artifact",
      reason: expect.stringContaining("temp directory is read-only"),
    });
    expect(value.loads()).toBe(0);
  });

  it.each([
    ["access", undefined],
    ["powershell", true],
    ["write", true],
  ] as const)(
    "maps a %s projection refusal to the projection stage without loading",
    (check, retryable) => {
      const value = fixture();
      const loaded = loadWindowsNativeAuthority({
        ...value.host,
        projectArtifact: () => {
          throw new WindowsNativeProjectionError(check, "C:\\root", "detail");
        },
      });
      expect(loaded).toMatchObject({
        available: false,
        failureStage: "projection",
        reason: expect.stringContaining(`failed check: ${check}`),
      });
      expect(loaded.available === false ? loaded.retryable : "available").toBe(
        retryable,
      );
      expect(windowsNativeFailureRemediation("projection")).toContain(
        "~/.rea/cache/native/windows",
      );
      expect(value.loads()).toBe(0);
    },
  );

  it.each([undefined, false])(
    "refuses loadedImageBinding %j",
    (loadedImageBinding) => {
      const value = fixture();
      value.behavior.inspected.loadedImageBinding = loadedImageBinding;
      expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
        available: false,
        failureStage: "inspection",
        reason: expect.stringContaining("loadedImageBinding"),
      });
    },
  );

  it("withholds authority when loaded_image_verify throws", () => {
    const value = fixture();
    value.behavior.verify = () => {
      throw new Error("Loaded native image is not the expected projection");
    };
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: false,
      failureStage: "inspection",
      reason: expect.stringContaining("not the expected projection"),
    });
  });

  it("refuses an opened file other than the loaded image", () => {
    const value = fixture();
    value.behavior.openedFileId = "fedcba9876543210fedcba9876543210";
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: false,
      failureStage: "inspection",
      reason: expect.stringContaining("not the loaded image"),
    });
    expect(value.calls.at(-1)?.operation).toBe("close");
  });

  it("refuses bytes read back that differ from the manifest digest", () => {
    const value = fixture();
    value.behavior.image = Buffer.from(value.bytes);
    value.behavior.image[127] = (value.behavior.image[127] ?? 0) ^ 1;
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: false,
      failureStage: "inspection",
      reason: expect.stringContaining("SHA-256"),
    });
  });

  it("closes the image handle when reading throws", () => {
    const value = fixture();
    value.behavior.read = () => {
      throw new Error("read denied");
    };
    expect(loadWindowsNativeAuthority(value.host)).toMatchObject({
      available: false,
      failureStage: "inspection",
      reason: expect.stringContaining("read denied"),
    });
    expect(value.calls.at(-1)).toEqual({
      operation: "close",
      arguments_: [value.handle],
    });
  });
});

describe("system authority cache", () => {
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
