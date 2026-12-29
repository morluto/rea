import { isAbsolute } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  unsupportedTarget,
} from "../../domain/analysisErrorCore.js";
import {
  describeElectronFuseFindings,
  electronFuseName,
  electronFuseState,
  ELECTRON_FUSE_STATE_BYTES,
  type ElectronFuseReport,
  type ElectronFuseSlice,
} from "../../domain/electron/electronFuses.js";
import type { GoBinary } from "../../domain/go/goBinary.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import { RELEASE_EXPOSURE_PROVIDER } from "../../domain/investigationProviders.js";
import {
  PACKAGED_NATIVE_IMAGES,
  releaseExposureReportSchema,
  type ReleaseExposureScan,
} from "../../domain/releaseExposure.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { ReleaseExposurePort } from "../../ports/releaseExposure/ReleaseExposurePort.js";
import { ReleaseExposureService } from "./ReleaseExposureService.js";
import { releaseOwnedCleanup } from "../../../tests/support/cleanupRelease.js";

const SHA = "ab".repeat(32);

const directoryTarget = (
  selectedPath: string,
  kind: "directory" | "app",
): ReleaseExposureScan["target"] => ({
  selected_path: selectedPath,
  kind,
  format: "directory",
  sha256: null,
});

const scan = (
  overrides: Partial<ReleaseExposureScan> = {},
): ReleaseExposureScan => ({
  target: {
    selected_path: "/work/app",
    kind: "file",
    format: "file",
    sha256: SHA,
  },
  subject: { path: "/work/app", sha256: SHA, format: "file" },
  native_images: [],
  fuse_candidates: [],
  source_maps: {
    embedded: 0,
    without_sources: 0,
    unparsed: 0,
    skipped: 0,
    samples: [],
  },
  extractable: {
    formats: [],
    readable_members: 0,
    unreadable_members: 0,
    samples: [],
  },
  debug_companions: { paths: [], skipped: 0 },
  pdb: { examined: 0, paths: [], failed: 0 },
  text_members: { scanned: 0, skipped: 0 },
  coverage: "complete",
  omitted: [],
  limitations: [],
  ...overrides,
});

const evidence = (result: unknown) =>
  createEvidence(
    { path: "/work/app", sha256: SHA, format: "file" },
    RELEASE_EXPOSURE_PROVIDER,
    {
      operation: "audit_release_exposure",
      parameters: {},
      result,
      confidence: "observed",
    },
  );

type OwnerInspect = (
  input: unknown,
  options?: ExecutionOptions,
) => Promise<Result<Evidence, AnalysisError>>;

const owners = (
  scanned: ReleaseExposureScan,
  textMembers: readonly (readonly [string, string])[] = [],
  interruption?: AnalysisError,
) => {
  const desktop = {
    inspect: vi.fn<OwnerInspect>(async () =>
      ok(evidence(nativeDesktopReport())),
    ),
    close: vi.fn(async () => undefined),
  };
  const electronFuses = {
    inspect: vi.fn<OwnerInspect>(async () =>
      err(
        unsupportedTarget(
          "inspect_electron_fuses",
          "/work/app",
          "fixture",
          "unsupported",
        ),
      ),
    ),
    close: vi.fn(async () => undefined),
  };
  const goBinaries = {
    inspect: vi.fn<OwnerInspect>(async () =>
      err(
        unsupportedTarget(
          "inspect_go_binary",
          "/work/app",
          "fixture",
          "unsupported",
        ),
      ),
    ),
    close: vi.fn(async () => undefined),
  };
  const rustBinaries = {
    inspect: vi.fn<OwnerInspect>(async () =>
      err(
        unsupportedTarget(
          "inspect_rust_binary",
          "/work/app",
          "fixture",
          "unsupported",
        ),
      ),
    ),
    close: vi.fn(async () => undefined),
  };
  const service = new ReleaseExposureService({
    reader: {
      identity: RELEASE_EXPOSURE_PROVIDER,
      inspect: vi.fn<ReleaseExposurePort["inspect"]>(
        async (_input, _options, visitText, visitInterruptedScan) => {
          for (const [text, location] of textMembers) visitText(text, location);
          if (interruption === undefined) return ok(scanned);
          visitInterruptedScan?.(scanned);
          return err(interruption);
        },
      ),
      close: vi.fn(async () => undefined),
    },
    desktop,
    electronFuses,
    goBinaries,
    rustBinaries,
  });
  return { service, desktop, electronFuses, goBinaries, rustBinaries };
};

describe("ReleaseExposureService", () => {
  it("keeps one owner failure on that check", async () => {
    const { service, desktop, goBinaries, rustBinaries } = owners(
      scan({
        target: directoryTarget("/work/tree", "directory"),
        subject: { path: "/work/tree", sha256: SHA, format: "directory" },
        native_images: [{ path: "/work/tree/app", format: "elf" }],
      }),
    );
    desktop.inspect.mockResolvedValue(
      err(new AnalysisInputError("inspect_desktop_application")),
    );
    goBinaries.inspect.mockResolvedValue(
      err(
        unsupportedTarget(
          "inspect_go_binary",
          "/work/tree/app",
          "fixture",
          "not a Go binary",
        ),
      ),
    );
    rustBinaries.inspect.mockResolvedValue(
      err(new AnalysisInputError("inspect_rust_binary")),
    );
    const result = await service.inspect({ path: "/work/tree" });
    if (!result.ok) throw result.error;
    const report = result.value.normalized_result as {
      checks: {
        id: string;
        status: string;
        observation: { samples: string[] };
      }[];
      coverage: { inapplicable_checks: string[] };
    };
    expect(report.coverage.inapplicable_checks).toContain("go.build_paths");
    expect(
      report.checks.find((check) => check.id === "go.build_paths"),
    ).toBeUndefined();
    expect(
      report.checks.find((check) => check.id === "rust.dependency_metadata")
        ?.status,
    ).toBe("unknown");
    expect(
      report.checks.find((check) => check.id === "electron.run_as_node")
        ?.status,
    ).toBe("unknown");
    expect(
      report.checks.find((check) => check.id === "electron.run_as_node")
        ?.observation.samples,
    ).toContain("Invalid analysis input for inspect_desktop_application");
    await service.close();
  });

  it("treats a universal Mach-O as unknown metadata without calling the readers", async () => {
    const { service, goBinaries, rustBinaries } = owners(
      scan({
        native_images: [{ path: "/work/app", format: "mach-o-universal" }],
      }),
    );
    const result = await service.inspect({ path: "/work/app" });
    if (!result.ok) throw result.error;
    const report = result.value.normalized_result as {
      checks: {
        id: string;
        status: string;
        observation: { samples: string[] };
      }[];
    };
    expect(
      report.checks.find((check) => check.id === "go.build_paths")?.status,
    ).toBe("unknown");
    expect(
      report.checks.find((check) => check.id === "go.build_paths")?.observation
        .samples,
    ).toContain("universal Mach-O needs an architecture");
    expect(goBinaries.inspect).not.toHaveBeenCalled();
    expect(rustBinaries.inspect).not.toHaveBeenCalled();
  });
});

describe("ReleaseExposureService cancellation", () => {
  it("keeps completed facts when a later owner is cancelled", async () => {
    const reason = new Error("caller stopped");
    const { service, electronFuses, goBinaries, rustBinaries } = owners(
      scan({
        source_maps: {
          embedded: 1,
          without_sources: 0,
          unparsed: 0,
          skipped: 0,
          samples: ["/work/app.js.map"],
        },
        fuse_candidates: [{ path: "/work/app", role: "native-image" }],
        native_images: [
          { path: "/work/app", format: "elf" },
          { path: "/work/helper", format: "elf" },
        ],
      }),
    );
    electronFuses.inspect.mockResolvedValue(
      ok(evidence(fuseReport([slice(0)]))),
    );
    goBinaries.inspect.mockResolvedValue(
      err(
        new AnalysisCancelledError("inspect_go_binary", {
          cause: reason,
        }),
      ),
    );
    const result = await service.inspect({ path: "/work/app" });
    if (result.ok) throw new Error("Expected a failed audit.");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(goBinaries.inspect).toHaveBeenCalledTimes(1);
    expect(rustBinaries.inspect).not.toHaveBeenCalled();
    const partial = result.error.partialObservation as Evidence;
    const report = releaseExposureReportSchema.parse(partial.normalized_result);
    const status = (id: string) =>
      report.checks.find((check) => check.id === id)?.status;
    expect(status("javascript.source_map_sources")).toBe("exposed");
    expect(status("electron.run_as_node")).toBe("not_observed");
    expect(status("go.build_paths")).toBe("unknown");
    expect(status("rust.dependency_metadata")).toBe("unknown");
  });
});

describe("ReleaseExposureService completed owner Evidence on cancellation", () => {
  const cancelledWith = (
    operation: string,
    result: unknown,
    reason = new Error("caller stopped"),
  ) =>
    err(
      new AnalysisCancelledError(operation, {
        cause: reason,
        partialObservation: evidence(result),
      }),
    );
  const audit = (result: Awaited<ReturnType<OwnerInspect>>) => {
    if (result.ok) throw new Error("Expected a failed audit.");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    return releaseExposureReportSchema.parse(
      (result.error.partialObservation as Evidence).normalized_result,
    );
  };

  it("keeps Go build paths from Evidence completed before cancellation", async () => {
    const reason = new Error("caller stopped");
    const { service, goBinaries, rustBinaries } = owners(
      scan({ native_images: [{ path: "/work/app", format: "elf" }] }),
    );
    goBinaries.inspect.mockResolvedValue(
      cancelledWith(
        "inspect_go_binary",
        goBinaryReport(
          goModule([{ key: "CGO_CFLAGS", value: "-I/private/build/include" }]),
        ),
        reason,
      ),
    );
    const result = await service.inspect({ path: "/work/app" });
    if (result.ok) throw new Error("Expected a cancelled audit.");
    expect(result.error.cause).toBe(reason);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cancelled",
      details: { operation: "audit_release_exposure" },
    });
    const report = audit(result);
    const check = report.checks.find((item) => item.id === "go.build_paths");
    expect(check?.status).toBe("exposed");
    expect(check?.observation.samples).toEqual(["/private/build/include"]);
    expect(rustBinaries.inspect).not.toHaveBeenCalled();
    expect(report.limitations).toContainEqual(
      expect.stringContaining("cancelled"),
    );
    expect(
      report.checks.find((item) => item.id === "rust.dependency_metadata")
        ?.status,
    ).toBe("unknown");
  });

  it("keeps Rust packages from Evidence completed before cancellation", async () => {
    const { service, rustBinaries } = owners(
      scan({ native_images: [{ path: "/work/app", format: "elf" }] }),
    );
    rustBinaries.inspect.mockResolvedValue(
      cancelledWith("inspect_rust_binary", rustBinaryReport()),
    );
    const report = audit(await service.inspect({ path: "/work/app" }));
    const check = report.checks.find(
      (item) => item.id === "rust.dependency_metadata",
    );
    expect(check?.observation.samples).toContain("serde");
  });

  it("does not attach completed Go Evidence for a file replaced after inventory", async () => {
    const { service, goBinaries } = owners(
      scan({
        native_images: [{ path: "/work/app", format: "elf", sha256: CHANGED }],
      }),
    );
    goBinaries.inspect.mockResolvedValue(
      cancelledWith(
        "inspect_go_binary",
        goBinaryReport(
          goModule([{ key: "CGO_CFLAGS", value: "-I/private/build/include" }]),
        ),
      ),
    );
    const report = audit(await service.inspect({ path: "/work/app" }));
    const check = report.checks.find((item) => item.id === "go.build_paths");
    expect(check?.status).toBe("unknown");
    expect(check?.observation.samples).not.toContain("/private/build/include");
  });
});

const unfinishedOwner = (operation: string) =>
  new ProviderCleanupError(
    "rea-owner",
    ["/work/app/descriptor"],
    { reason: "EPERM" },
    { operation },
  );
const partialAudit = (result: Awaited<ReturnType<OwnerInspect>>) => {
  if (result.ok) throw new Error("Expected a failed audit.");
  return releaseExposureReportSchema.parse(
    (result.error.partialObservation as Evidence).normalized_result,
  );
};

it.each(["pending", "released"] as const)(
  "preserves a Go cleanup failure with its %s owner and the partial audit",
  async (settlement) => {
    const { service, goBinaries, rustBinaries } = owners(
      scan({ native_images: [{ path: "/work/app", format: "elf" }] }),
    );
    const failure = unfinishedOwner("inspect_go_binary");
    failure.retainPartialObservation(
      evidence(
        goBinaryReport(
          goModule([{ key: "CGO_CFLAGS", value: "-I/private/build/include" }]),
        ),
      ),
    );
    expect(failure.cleanupIncomplete).toBe(true);
    const pending =
      settlement === "released"
        ? vi
            .spyOn(failure, "cleanupIncomplete", "get")
            .mockImplementationOnce(() => {
              queueMicrotask(() => releaseOwnedCleanup(failure));
              return true;
            })
        : undefined;
    goBinaries.inspect.mockResolvedValue(err(failure));
    try {
      const result = await service.inspect({ path: "/work/app" });
      if (result.ok) throw new Error("Expected a failed audit.");
      expect(result.error).toBe(failure);
      expect(failure.cleanupIncomplete).toBe(settlement === "pending");
      expect(failure.cleanupResources).toEqual(["/work/app/descriptor"]);
      expect(projectAnalysisError(result.error).details?.cleanup).toBe(
        settlement === "pending" ? "incomplete" : undefined,
      );
      expect(rustBinaries.inspect).not.toHaveBeenCalled();
      const report = partialAudit(result);
      expect(
        report.checks.find((check) => check.id === "go.build_paths"),
      ).toMatchObject({
        status: "exposed",
        observation: { samples: ["/private/build/include"] },
      });
      expect(
        report.checks.find((check) => check.id === "rust.dependency_metadata")
          ?.status,
      ).toBe("unknown");
      expect(report.limitations).toEqual(
        expect.arrayContaining([expect.stringContaining("unfinished cleanup")]),
      );
    } finally {
      pending?.mockRestore();
    }
  },
);

describe("ReleaseExposureService unfinished owner cleanup", () => {
  it("keeps the findings of a member scan stopped by unfinished cleanup", async () => {
    const failure = unfinishedOwner("inspect_release_exposure");
    const { service, desktop, goBinaries } = owners(
      scan({
        coverage: "unknown",
        native_images: [{ path: "/work/app", format: "elf" }],
        source_maps: {
          embedded: 1,
          without_sources: 0,
          unparsed: 0,
          skipped: 0,
          samples: ["/work/app.js.map"],
          embedded_paths: ["/work/app.js.map"],
          plain_paths: [],
        },
      }),
      [["-----BEGIN PRIVATE KEY-----\n", "/work/app.pem"]],
      failure,
    );
    const result = await service.inspect({ path: "/work/app" });
    expect(result).toMatchObject({ ok: false, error: failure });
    expect(failure.cleanupIncomplete).toBe(true);
    expect(desktop.inspect).not.toHaveBeenCalled();
    expect(goBinaries.inspect).not.toHaveBeenCalled();
    const report = partialAudit(result);
    const status = (id: string) =>
      report.checks.find((check) => check.id === id)?.status;
    expect(status("javascript.source_map_sources")).toBe("exposed");
    expect(status("text.credential_markers")).toBe("exposed");
    expect(status("go.build_paths")).toBe("unknown");
  });

  it("returns a thrown Rust failure with the partial audit", async () => {
    const { service, rustBinaries } = owners(
      scan({ native_images: [{ path: "/work/app", format: "elf" }] }),
    );
    const failure = unfinishedOwner("inspect_rust_binary");
    rustBinaries.inspect.mockRejectedValue(failure);
    const result = await service.inspect({ path: "/work/app" });
    expect(result).toMatchObject({ ok: false, error: failure });
    partialAudit(result);
  });

  it("returns a desktop failure with the partial audit", async () => {
    const { service, desktop, goBinaries } = owners(
      scan({
        target: directoryTarget("/work/app", "directory"),
        subject: { path: "/work/app", sha256: SHA, format: "directory" },
        native_images: [{ path: "/work/app/app", format: "elf" }],
      }),
    );
    const failure = unfinishedOwner("inspect_desktop_application");
    desktop.inspect.mockResolvedValue(err(failure));
    const result = await service.inspect({ path: "/work/app" });
    expect(result).toMatchObject({ ok: false, error: failure });
    expect(goBinaries.inspect).not.toHaveBeenCalled();
    partialAudit(result);
  });

  it.each([
    [
      "cancellation",
      () => new AnalysisCancelledError("inspect_electron_fuses"),
    ],
    ["unfinished cleanup", () => unfinishedOwner("inspect_electron_fuses")],
  ] as const)(
    "preserves fuse %s and stops later owners",
    async (_, createFailure) => {
      const path = "/work/app/app";
      const { service, electronFuses, goBinaries } = owners(
        scan({
          fuse_candidates: [{ role: "native-image", path }],
          native_images: [{ path, format: "elf" }],
        }),
      );
      const failure = createFailure();
      electronFuses.inspect.mockResolvedValue(err(failure));
      const result = await service.inspect({ path: "/work/app" });
      if (result.ok) throw new Error("Expected a stopped audit.");
      expect(result.error).toBe(failure);
      expect(goBinaries.inspect).not.toHaveBeenCalled();
      expect(
        partialAudit(result).checks.find(({ id }) => id === "go.build_paths")
          ?.status,
      ).toBe("unknown");
    },
  );
});

const CHANGED = "cd".repeat(32);

describe("ReleaseExposureService image identity", () => {
  it("does not attach Go facts from a file replaced after inventory", async () => {
    const { service, goBinaries } = owners(
      scan({
        native_images: [{ path: "/work/app", format: "elf", sha256: CHANGED }],
      }),
    );
    goBinaries.inspect.mockResolvedValue(
      ok(evidence(goBinaryReport({ ...goModule([]), path: "/Users/dev/app" }))),
    );
    const result = await service.inspect({ path: "/work/app" });
    if (!result.ok) throw result.error;
    const check = releaseExposureReportSchema
      .parse(result.value.normalized_result)
      .checks.find((item) => item.id === "go.build_paths");
    expect(check?.status).toBe("unknown");
    expect(check?.observation.counts.paths).toBe(0);
  });

  it("does not attach Rust facts from a file replaced after inventory", async () => {
    const { service, rustBinaries } = owners(
      scan({
        native_images: [{ path: "/work/app", format: "elf", sha256: CHANGED }],
      }),
    );
    rustBinaries.inspect.mockResolvedValue(ok(evidence(rustBinaryReport())));
    const result = await service.inspect({ path: "/work/app" });
    if (!result.ok) throw result.error;
    const check = releaseExposureReportSchema
      .parse(result.value.normalized_result)
      .checks.find((item) => item.id === "rust.dependency_metadata");
    expect(check?.status).toBe("unknown");
    expect(check?.observation.counts.packages).toBe(0);
    expect(check?.observation.samples).not.toContain("serde");
  });
});

describe("ReleaseExposureService fuse image identity", () => {
  it("binds a native-image fuse read to that image, not any inventoried digest", async () => {
    const { service, electronFuses } = owners(
      scan({
        native_images: [
          { path: "/work/app", format: "elf", sha256: CHANGED },
          { path: "/work/helper", format: "elf", sha256: SHA },
        ],
      }),
    );
    electronFuses.inspect.mockImplementation(async (input) =>
      (input as { path: string }).path === "/work/app"
        ? ok(evidence(fuseReport([slice(0)])))
        : err(
            unsupportedTarget(
              "inspect_electron_fuses",
              "/work/helper",
              "fixture",
              "unsupported",
            ),
          ),
    );
    const result = await service.inspect({ path: "/work/app" });
    if (!result.ok) throw result.error;
    expect(
      releaseExposureReportSchema
        .parse(result.value.normalized_result)
        .checks.find((item) => item.id === "electron.run_as_node")?.status,
    ).toBe("unknown");
  });

  it("accepts an app bundle's fuse read when its file is an inventoried image", async () => {
    const framework = "/work/App.app/framework";
    const bundle = scan({
      target: directoryTarget("/work/App.app", "app"),
      fuse_candidates: [{ path: "/work/App.app", role: "app-bundle" }],
    });
    const status = async (sha256: string) => {
      const { service, desktop, electronFuses } = owners({
        ...bundle,
        native_images: [{ path: framework, format: "elf", sha256 }],
      });
      desktop.inspect.mockResolvedValue(
        err(new AnalysisInputError("inspect_desktop_application")),
      );
      electronFuses.inspect.mockResolvedValue(
        ok(evidence(fuseReport([slice(0)], { resolved_path: framework }))),
      );
      const result = await service.inspect({ path: "/work/App.app" });
      if (!result.ok) throw result.error;
      return releaseExposureReportSchema
        .parse(result.value.normalized_result)
        .checks.find((item) => item.id === "electron.run_as_node")?.status;
    };
    expect(await status(SHA)).toBe("not_observed");
    expect(await status(CHANGED)).toBe("unknown");
  });
});

describe("ReleaseExposureService fuse slice coverage", () => {
  const status = async (slices: ElectronFuseSlice[]) => {
    const { service, electronFuses } = owners(
      scan({ native_images: [{ path: "/work/app", format: "elf" }] }),
    );
    electronFuses.inspect.mockResolvedValue(ok(evidence(fuseReport(slices))));
    const result = await service.inspect({ path: "/work/app" });
    if (!result.ok) throw result.error;
    const report = releaseExposureReportSchema.parse(
      result.value.normalized_result,
    );
    return report.coverage.inapplicable_checks.includes("electron.run_as_node")
      ? "inapplicable"
      : report.checks.find((item) => item.id === "electron.run_as_node")
          ?.status;
  };

  it("needs every slice to decide before a check is not observed", async () => {
    expect(await status([slice(0), slice(1)])).toBe("not_observed");
    expect(await status([slice(0), slice(1, { sentinels: 0 })])).toBe(
      "unknown",
    );
    expect(await status([slice(0), slice(1, { wireVersion: 2 })])).toBe(
      "unknown",
    );
    expect(await status([slice(0), slice(1, { fuses: 0 })])).toBe("unknown");
  });

  it("keeps an exposed slice exposed beside an undecided slice", async () => {
    expect(
      await status([
        slice(0, { state: ELECTRON_FUSE_STATE_BYTES.enabled }),
        slice(1, { sentinels: 0 }),
      ]),
    ).toBe("exposed");
  });

  it("leaves a file with no sentinel without fuse implications", async () => {
    expect(await status([slice(0, { sentinels: 0 })])).toBe("inapplicable");
  });
});

describe("ReleaseExposureService fuse sampling", () => {
  it("keeps fuse checks unknown when a truncated desktop scan finds no Electron candidate", async () => {
    const { service, desktop } = owners(directoryScan([]));
    const report = nativeDesktopReport();
    desktop.inspect.mockResolvedValue(
      ok(
        evidence({
          ...report,
          coverage: { ...report.coverage, status: "partial" },
        }),
      ),
    );
    expect(await runAsNode(service)).toMatchObject({
      status: "unknown",
      observation: {
        samples: expect.arrayContaining([
          "Desktop application coverage is partial.",
        ]),
      },
    });
  });
});

const directoryScan = (paths: readonly string[]) => {
  const images = paths.map((path) => ({ path, format: "elf" as const }));
  return scan({
    target: directoryTarget("/work/app", "directory"),
    subject: { path: "/work/app", sha256: SHA, format: "directory" },
    native_images: images,
    fuse_candidates: images.map((image) => ({
      path: image.path,
      role: "native-image" as const,
    })),
  });
};

const runAsNode = async (
  service: ReleaseExposureService,
  path = "/work/app",
) => {
  const result = await service.inspect({ path });
  if (!result.ok) throw result.error;
  const report = releaseExposureReportSchema.parse(
    result.value.normalized_result,
  );
  return report.coverage.inapplicable_checks.includes("electron.run_as_node")
    ? { status: "inapplicable" as const }
    : report.checks.find((check) => check.id === "electron.run_as_node");
};

const app = (...paths: string[]) => paths.map((path) => `/work/app/${path}`);
const framework = (bundle: string) =>
  `${bundle}.app/Contents/Frameworks/Electron Framework.framework/Electron Framework`;

const inspectHosts = async (
  scanned: ReleaseExposureScan,
  layouts: Result<Evidence, AnalysisError>,
  withoutSentinel: readonly string[] = [],
) => {
  const { service, desktop, electronFuses } = owners(scanned);
  desktop.inspect.mockResolvedValue(layouts);
  electronFuses.inspect.mockImplementation(async (input) =>
    ok(
      evidence(
        fuseReport(
          withoutSentinel.includes((input as { path: string }).path)
            ? [slice(0, { sentinels: 0 })]
            : [slice(0)],
        ),
      ),
    ),
  );
  const selected = scanned.target.selected_path;
  const check = await runAsNode(
    service,
    isAbsolute(selected) ? selected : "/work/app",
  );
  return {
    status: check?.status,
    read: electronFuses.inspect.mock.calls.map(
      ([input]) => (input as { path: string }).path,
    ),
  };
};

const bundleScan = (selected: string, images: readonly string[]) => {
  const { native_images, fuse_candidates } = directoryScan(images);
  return {
    ...appScan,
    target: { ...appScan.target, selected_path: selected },
    native_images,
    fuse_candidates: [
      { path: selected, role: "app-bundle" as const },
      ...fuse_candidates,
    ],
  };
};

describe("ReleaseExposureService Electron hosts", () => {
  it.each([
    [
      "the named host was sampled ahead of its siblings",
      ["one.exe", "two.exe", "three.exe", "four.exe", "app.exe"],
      [],
      "resources/app.asar",
    ],
    [
      "a launcher has no sentinel beside its bundle's framework",
      [framework("App"), "App.app/Contents/MacOS/App"],
      ["App.app/Contents/MacOS/App"],
      "App.app/Contents/Resources/app.asar",
    ],
    [
      "every possible host reports them",
      ["one.exe", "two.exe"],
      [],
      "resources/app.asar",
    ],
  ])(
    "settles safe fuses when %s",
    async (_, images, withoutSentinel, layout) => {
      const { status } = await inspectHosts(
        directoryScan(app(...images)),
        electronLayouts([layout]),
        app(...withoutSentinel),
      );
      expect(status).toBe("not_observed");
    },
  );

  it.each([
    ["the first possible host of a layout", "one.exe", ["resources/app.asar"]],
    ["the last possible host of a layout", "two.exe", ["resources/app.asar"]],
    ["one image and no layout was found", "one.exe", []],
  ])(
    "keeps safe fuses unknown past a sentinel-less %s",
    async (_, host, layouts) => {
      const { status } = await inspectHosts(
        directoryScan(app("one.exe", "two.exe")),
        electronLayouts(layouts),
        app(host),
      );
      expect(status).toBe("unknown");
    },
  );

  it.each([
    [
      "an image outside the only layout",
      ["a/a", "b/launcher"],
      ["a"],
      "b/launcher",
    ],
    [
      "a second layout's unnamed possible host",
      ["a/a.exe", "b/launcher.exe"],
      ["a", "b"],
      "b/launcher.exe",
    ],
    [
      "a dotted executable inside a layout",
      ["a/helper", "a/libone.so", "a/libtwo.so", "a/libthree.so", "a/my.app"],
      ["a"],
      "a/my.app",
    ],
  ])(
    "reads %s and keeps safe fuses unknown when it has no sentinel",
    async (_, images, layouts, host) => {
      const { status, read } = await inspectHosts(
        directoryScan(app(...images)),
        electronLayouts(layouts.map((name) => `${name}/resources/app.asar`)),
        app(host),
      );
      expect(status).toBe("unknown");
      expect(read).toContain(`/work/app/${host}`);
    },
  );
});

describe("ReleaseExposureService unread Electron hosts", () => {
  it.each([
    [
      "an unnamed possible host of the root layout",
      ["one.exe", "two.exe", "three.exe", "four.exe", "five.exe"],
      "five.exe",
      ["resources/app.asar"],
    ],
    [
      "a dotted possible host outside the only layout",
      ["a/a.exe", "a/one.exe", "a/two.exe", "a/three.exe", "b/My.App"],
      "b/My.App",
      ["a/resources/app.asar"],
    ],
    [
      "every host of a second layout",
      ["a/a.exe", "a/one.exe", "a/two.exe", "a/three.exe", "b/launcher.exe"],
      "b/launcher.exe",
      ["a/resources/app.asar", "b/resources/app.asar"],
    ],
    [
      "one of a layout's named hosts",
      ["a/a.exe", "a/electron.exe", "b/b.exe", "c/c.exe", "d/d.exe"],
      "a/electron.exe",
      ["a", "b", "c", "d"].map((name) => `${name}/resources/app.asar`),
    ],
  ])(
    "keeps safe fuses unknown when the sample dropped %s",
    async (_, images, dropped, layouts) => {
      const { status, read } = await inspectHosts(
        directoryScan(app(...images)),
        electronLayouts(layouts),
      );
      expect(status).toBe("unknown");
      expect(read).toHaveLength(4);
      expect(read).not.toContain(`/work/app/${dropped}`);
    },
  );

  it("keeps safe fuses unknown when inventory stopped after the named host", async () => {
    const { status } = await inspectHosts(
      { ...directoryScan(app("a/a.exe")), coverage: "unknown" },
      electronLayouts(["a/resources/app.asar"]),
    );
    expect(status).toBe("unknown");
  });

  it("samples the Electron executable ahead of neighboring libraries", async () => {
    const { status, read } = await inspectHosts(
      directoryScan(
        app(
          "ffmpeg.dll",
          "libEGL.dll",
          "vk_swiftshader.dll",
          "d3dcompiler.dll",
          "MyApp.exe",
        ),
      ),
      electronLayouts(["resources/app.asar"]),
    );
    expect(status).toBe("not_observed");
    expect(read).toHaveLength(4);
    expect(read[0]).toBe("/work/app/MyApp.exe");
  });

  it("keeps safe fuses unknown when discovery stopped after one layout", async () => {
    const report = electronDesktopReport();
    const { status } = await inspectHosts(
      directoryScan(app("app.exe")),
      ok(
        evidence({
          ...report,
          coverage: { ...report.coverage, status: "partial" },
        }),
      ),
    );
    expect(status).toBe("unknown");
  });

  it("keeps one bundle's safe fuses from settling another bundle in a directory", async () => {
    const { status } = await inspectHosts(
      directoryScan(app(framework("A"), framework("B"))),
      electronLayouts([
        "A.app/Contents/Resources/app.asar",
        "B.app/Contents/Resources/app.asar",
      ]),
      app(framework("B")),
    );
    expect(status).toBe("unknown");
  });

  it("keeps a selected carrier's safe fuses unknown past its packaged native member", async () => {
    const carrier = scan({
      target: {
        selected_path: "/work/app",
        kind: "executable",
        format: "mach-o",
        sha256: SHA,
      },
      native_images: [{ path: "/work/app", format: "mach-o" }],
      fuse_candidates: [{ path: "/work/app", role: "native-image" }],
    });
    const layouts = ok(evidence(nativeDesktopReport()));
    expect((await inspectHosts(carrier, layouts)).status).toBe("not_observed");
    const omitted = [
      { subject: PACKAGED_NATIVE_IMAGES, count: 1, reason: "x" },
    ];
    expect((await inspectHosts({ ...carrier, omitted }, layouts)).status).toBe(
      "unknown",
    );
  });

  it.each([
    [
      "Windows",
      "resources/app.asar",
      {
        selected: "C:\\ship\\App",
        canonical: "C:\\real\\App",
        separator: "\\",
      },
    ],
    [
      "POSIX",
      "resources/app/package.json",
      {
        selected: "/work/app",
        canonical: "/private/work/app",
        separator: "/",
      },
    ],
  ])(
    "settles the named %s host of %s under a canonical layout and a caller path with a trailing separator",
    async (_, basis, { selected, canonical, separator }) => {
      const path = `${selected}${separator}`;
      const helper = `${path}helper.exe`;
      const scanned = directoryScan([`${path}App.exe`, helper]);
      const { status } = await inspectHosts(
        { ...scanned, target: { ...scanned.target, selected_path: path } },
        electronLayouts([basis], { path, canonical, separator }),
        [helper],
      );
      expect(status).toBe("not_observed");
    },
  );
});

describe("ReleaseExposureService Electron bundle layouts", () => {
  it.each([
    ["with", ["Contents/Resources/Inner.app/"], "unknown"],
    ["without", [], "not_observed"],
  ])(
    "lets an app bundle read settle only its own layout %s a nested Electron app past the sample",
    async (_, nested, expected) => {
      const root = "/work/App.app";
      const { status } = await inspectHosts(
        bundleScan(root, [
          `/work/${framework("App")}`,
          ...["App", "one", "two"].map(
            (name) => `${root}/Contents/MacOS/${name}`,
          ),
          ...nested.map((inner) => `${root}/${inner}Contents/MacOS/Helper`),
        ]),
        electronLayouts(
          ["", ...nested].map((inner) => `${inner}Contents/Resources/app.asar`),
          { path: root, canonical: "/private/work/App.app" },
        ),
      );
      expect(status).toBe(expected);
    },
  );
});

const appScan = scan({
  target: directoryTarget("/work/App.app", "app"),
  fuse_candidates: [{ path: "/work/App.app", role: "app-bundle" }],
});

const frameworkDesktopReport = () => ({
  ...nativeDesktopReport(),
  files: [
    {
      ...electronDesktopReport().files[0],
      path: "Contents/Frameworks/Electron Framework.framework/Electron Framework",
      local_path:
        "/work/App.app/Contents/Frameworks/Electron Framework.framework/Electron Framework",
    },
  ],
});

describe("ReleaseExposureService Electron applicability", () => {
  const noSentinel = ok(evidence(fuseReport([slice(0, { sentinels: 0 })])));
  const unreadable = err(new AnalysisInputError("inspect_electron_fuses"));

  it("reads safe fuses on an asar: false directory instead of ruling Electron out", async () => {
    const { service, electronFuses } = owners(
      directoryScan(["/work/app/electron"]),
    );
    electronFuses.inspect.mockResolvedValue(
      ok(evidence(fuseReport([slice(0)]))),
    );
    expect((await runAsNode(service))?.status).toBe("not_observed");
  });

  it("keeps safe fuses unknown when inventory may have missed the executable", async () => {
    const { service, electronFuses } = owners({
      ...directoryScan(["/work/app/helper"]),
      coverage: "unknown",
    });
    electronFuses.inspect.mockResolvedValue(
      ok(evidence(fuseReport([slice(0)]))),
    );
    expect((await runAsNode(service))?.status).toBe("unknown");
  });

  it("keeps safe fuses decided on a selected executable with unknown inventory", async () => {
    const { service, electronFuses } = owners(
      scan({
        target: {
          selected_path: "/work/app",
          kind: "executable",
          format: "elf",
          sha256: SHA,
        },
        native_images: [{ path: "/work/app", format: "elf" }],
        fuse_candidates: [{ path: "/work/app", role: "native-image" }],
        coverage: "unknown",
      }),
    );
    electronFuses.inspect.mockResolvedValue(
      ok(evidence(fuseReport([slice(0)]))),
    );
    expect((await runAsNode(service))?.status).toBe("not_observed");
  });

  it("does not hide a failed fuse read behind a missing ASAR hint", async () => {
    const { service, electronFuses } = owners(
      directoryScan(["/work/app/electron"]),
    );
    electronFuses.inspect.mockResolvedValue(unreadable);
    expect(await runAsNode(service)).toMatchObject({
      status: "unknown",
      observation: {
        samples: expect.arrayContaining([
          expect.stringContaining(
            "No resources/app.asar or resources/app Electron layout was found",
          ),
        ]),
      },
    });
  });

  it("rules out Electron once every native image was read without a sentinel", async () => {
    const { service, electronFuses } = owners(
      directoryScan(["/work/app/one", "/work/app/two"]),
    );
    electronFuses.inspect.mockResolvedValue(noSentinel);
    expect((await runAsNode(service))?.status).toBe("inapplicable");
  });

  it.each([
    ["an image past the sample", { omit: true, coverage: "complete" }],
    ["unknown inventory coverage", { omit: false, coverage: "unknown" }],
  ] as const)("does not rule out Electron with %s", async (_, input) => {
    const paths = ["a", "b", "c", "d", ...(input.omit ? ["e"] : [])];
    const { service, electronFuses } = owners({
      ...directoryScan(paths.map((name) => `/work/app/${name}`)),
      coverage: input.coverage,
    });
    electronFuses.inspect.mockResolvedValue(noSentinel);
    expect((await runAsNode(service))?.status).toBe("unknown");
  });

  it("does not rule out Electron past a packaged native image", async () => {
    const { service, electronFuses } = owners({
      ...directoryScan(["/work/app/one"]),
      omitted: [{ subject: PACKAGED_NATIVE_IMAGES, count: 1, reason: "x" }],
    });
    electronFuses.inspect.mockResolvedValue(noSentinel);
    expect((await runAsNode(service))?.status).toBe("unknown");
  });

  it("does not rule out Electron when one image could not be read", async () => {
    const { service, electronFuses } = owners(
      directoryScan(["/work/app/one", "/work/app/two"]),
    );
    electronFuses.inspect
      .mockResolvedValueOnce(noSentinel)
      .mockResolvedValueOnce(unreadable);
    expect((await runAsNode(service))?.status).toBe("unknown");
  });

  it("does not treat a directory with no native image as proof", async () => {
    const { service, electronFuses } = owners(directoryScan([]));
    expect((await runAsNode(service))?.status).toBe("unknown");
    expect(electronFuses.inspect).not.toHaveBeenCalled();
  });

  it("rules out Electron on an app bundle with no Electron Framework", async () => {
    const { service, electronFuses } = owners(appScan);
    electronFuses.inspect.mockResolvedValue(unreadable);
    const result = await service.inspect({ path: "/work/App.app" });
    if (!result.ok) throw result.error;
    const report = releaseExposureReportSchema.parse(
      result.value.normalized_result,
    );
    expect(
      report.checks.filter(({ id }) => id.startsWith("electron.")),
    ).toEqual([]);
    expect(
      report.coverage.inapplicable_checks.filter((id) =>
        id.startsWith("electron."),
      ),
    ).toEqual([
      "electron.run_as_node",
      "electron.asar_integrity",
      "electron.only_load_from_asar",
      "electron.node_cli_inspect",
    ]);
  });

  it.each([
    ["a sentinel-free", noSentinel],
    ["an unreadable", unreadable],
  ] as const)(
    "keeps the checks unknown on an asar: false bundle with %s framework",
    async (_, read) => {
      const { service, desktop, electronFuses } = owners(appScan);
      desktop.inspect.mockResolvedValue(ok(evidence(frameworkDesktopReport())));
      electronFuses.inspect.mockResolvedValue(read);
      expect((await runAsNode(service, "/work/App.app"))?.status).toBe(
        "unknown",
      );
    },
  );
});

describe("ReleaseExposureService asar: false bundle with partial inventory", () => {
  it("keeps safe fuses unknown when inventory stopped after the bundle framework", async () => {
    const framework =
      "/work/App.app/Contents/Frameworks/Electron Framework.framework/Electron Framework";
    const { service, desktop, electronFuses } = owners({
      ...appScan,
      native_images: [{ path: framework, format: "mach-o", sha256: SHA }],
      coverage: "unknown",
    });
    desktop.inspect.mockResolvedValue(ok(evidence(frameworkDesktopReport())));
    electronFuses.inspect.mockResolvedValue(
      ok(evidence(fuseReport([slice(0)]))),
    );
    expect((await runAsNode(service, "/work/App.app"))?.status).toBe("unknown");
  });
});

describe("ReleaseExposureService app bundle with a sidecar", () => {
  const unreadable = err(new AnalysisInputError("inspect_electron_fuses"));
  const FRAMEWORK =
    "/work/App.app/Contents/Frameworks/Electron Framework.framework/Electron Framework";
  const SIDECAR = "/work/App.app/Contents/Resources/sidecar";
  const framework = (body: ElectronFuseSlice) =>
    ok(evidence(fuseReport([body], { resolved_path: FRAMEWORK })));
  const sidecar = (body: ElectronFuseSlice) =>
    ok(
      evidence(fuseReport([body], { resolved_path: SIDECAR, sha256: CHANGED })),
    );
  const safeFramework = framework(slice(0));
  const safeSidecar = sidecar(slice(0));
  const runAsNodeOn = sidecar(
    slice(0, { state: ELECTRON_FUSE_STATE_BYTES.enabled }),
  );
  const bundleWithSidecar = () => {
    const parts = owners({
      ...appScan,
      native_images: [
        { path: FRAMEWORK, format: "mach-o", sha256: SHA },
        { path: SIDECAR, format: "mach-o", sha256: CHANGED },
      ],
    });
    parts.desktop.inspect.mockResolvedValue(
      ok(evidence(frameworkDesktopReport())),
    );
    return parts;
  };
  const readPaths = (inspect: ReturnType<typeof vi.fn>) =>
    inspect.mock.calls.map((call) => (call[0] as { path: string }).path);

  it("reports RunAsNode exposed on the sidecar and reads the framework once", async () => {
    const { service, electronFuses } = bundleWithSidecar();
    electronFuses.inspect.mockImplementation(async (input) =>
      (input as { path: string }).path === SIDECAR
        ? runAsNodeOn
        : safeFramework,
    );
    const check = await runAsNode(service, "/work/App.app");
    expect(check).toMatchObject({
      status: "exposed",
      locations: expect.arrayContaining([
        expect.objectContaining({ path: SIDECAR }),
      ]),
    });
    expect(readPaths(electronFuses.inspect)).toEqual([
      "/work/App.app",
      SIDECAR,
    ]);
  });

  it.each([
    ["sentinel-free", framework(slice(0, { sentinels: 0 }))],
    [
      "unsupported",
      err(
        unsupportedTarget(
          "inspect_electron_fuses",
          "/work/App.app",
          "fixture",
          "unsupported",
        ),
      ),
    ],
  ] as const)(
    "keeps a safe sidecar from standing for an %s framework",
    async (_, framework) => {
      const { service, electronFuses } = bundleWithSidecar();
      electronFuses.inspect.mockImplementation(async (input) =>
        (input as { path: string }).path === SIDECAR ? safeSidecar : framework,
      );
      expect((await runAsNode(service, "/work/App.app"))?.status).toBe(
        "unknown",
      );
    },
  );

  it("keeps safe outer fuses unknown when the sidecar cannot be read", async () => {
    const { service, electronFuses } = bundleWithSidecar();
    electronFuses.inspect.mockImplementation(async (input) =>
      (input as { path: string }).path === SIDECAR ? unreadable : safeFramework,
    );
    expect((await runAsNode(service, "/work/App.app"))?.status).toBe("unknown");
  });
});

describe("ReleaseExposureService scanners and selected archives", () => {
  it("leaves fuse checks unknown on a selected ASAR because they were not read", async () => {
    const { service, desktop, electronFuses } = owners(
      scan({
        target: {
          selected_path: "/work/app.asar",
          kind: "asar",
          format: "asar",
          sha256: SHA,
        },
      }),
    );
    const result = await service.inspect({ path: "/work/app.asar" });
    if (!result.ok) throw result.error;
    const report = releaseExposureReportSchema.parse(
      result.value.normalized_result,
    );
    const fuses = report.checks.filter((check) =>
      check.id.startsWith("electron."),
    );
    expect(fuses.map((check) => check.status)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(fuses[0]?.observation.samples[0]).toContain(
      "does not include the Electron executable",
    );
    expect(desktop.inspect).not.toHaveBeenCalled();
    expect(electronFuses.inspect).not.toHaveBeenCalled();
  });
});

describe("ReleaseExposureService cleanup", () => {
  it("shares a failed close with concurrent and reentrant callers, then allows retry", async () => {
    const { service, desktop, goBinaries, rustBinaries } = owners(scan());
    const failure = new Error("desktop cleanup interrupted");
    let nested: Promise<void> | undefined;
    desktop.close.mockImplementationOnce(() => {
      nested = service.close();
      throw failure;
    });
    const results = await Promise.allSettled([
      service.close(),
      service.close(),
    ]);
    expect(results).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    await expect(nested).rejects.toBe(failure);
    expect(desktop.close).toHaveBeenCalledTimes(1);
    expect(goBinaries.close).toHaveBeenCalledTimes(1);
    expect(rustBinaries.close).toHaveBeenCalledTimes(1);

    await service.close();
    expect(desktop.close).toHaveBeenCalledTimes(2);
  });

  it("returns one typed owner close failure unchanged", async () => {
    const { service, desktop } = owners(scan());
    const denied = new ProviderCleanupError(
      "rea-desktop",
      ["/work/app/descriptor"],
      { reason: "EPERM" },
      { operation: "inspect_desktop_application" },
    );
    desktop.close.mockRejectedValue(denied);
    await expect(service.close()).rejects.toBe(denied);
  });

  it("keeps a reader failure's resources beside a typed owner failure", async () => {
    const { service, desktop, goBinaries } = owners(scan());
    desktop.close.mockRejectedValue(
      new ArtifactReaderFailure("unavailable", "close denied", {
        cleanup: { reason: "EPERM", resources: ["/work/app/descriptor"] },
      }),
    );
    goBinaries.close.mockRejectedValue(
      new ProviderCleanupError(
        "rea-go",
        ["/work/app/go"],
        { reason: "EPERM" },
        { operation: "inspect_go_binary" },
      ),
    );
    const failure: unknown = await service.close().catch((cause) => cause);
    if (!(failure instanceof ProviderCleanupError))
      throw new Error("Expected a typed cleanup failure.");
    expect(failure.cleanupResources).toEqual([
      "/work/app/descriptor",
      "/work/app/go",
    ]);
  });

  it("keeps resources and live bindings when several typed owners fail to close", async () => {
    const { service, desktop, goBinaries } = owners(scan());
    const first = new ProviderCleanupError(
      "rea-desktop",
      ["/work/app/desktop"],
      { reason: "EPERM" },
      { operation: "inspect_desktop_application" },
    );
    const second = new ProviderCleanupError(
      "rea-go",
      ["/work/app/go"],
      { reason: "EPERM" },
      { operation: "inspect_go_binary" },
    );
    desktop.close.mockRejectedValue(first);
    goBinaries.close.mockRejectedValue(second);
    const failure: unknown = await service.close().catch((cause) => cause);
    if (!(failure instanceof ProviderCleanupError))
      throw new Error("Expected a typed cleanup failure.");
    expect(failure.cleanupResources).toEqual([
      "/work/app/desktop",
      "/work/app/go",
    ]);
    releaseOwnedCleanup(first);
    expect(failure.cleanupIncomplete).toBe(true);
    releaseOwnedCleanup(second);
    expect(failure.cleanupIncomplete).toBe(false);
  });
});

const goModule = (settings: { key: string; value: string }[]) => ({
  path: "github.com/acme/app",
  main: null,
  dependencies: [],
  settings,
  unparsed_lines: [],
  unparsed_line_bytes_base64: [],
  complete: true,
});

describe("ReleaseExposureService Go reports", () => {
  it("projects a format-specific search path and leaves ambiguous ELF operands unknown", async () => {
    const search = goModule([
      { key: "-ldflags", value: "-r=$ORIGIN:/opt/private-runtime" },
    ]);
    const mach = await goReport(search, [], "mach-o");
    expect(
      mach.checks.find((item) => item.id === "go.build_paths"),
    ).toMatchObject({
      status: "exposed",
      observation: { samples: ["$ORIGIN:/opt/private-runtime"] },
    });

    const elf = await goReport(
      goModule([{ key: "CGO_LDFLAGS", value: "-Wl,-R,$ORIGIN/../lib" }]),
    );
    expect(
      elf.checks.find((item) => item.id === "go.build_paths"),
    ).toMatchObject({
      status: "unknown",
      observation: { counts: { paths: 0 } },
    });
    expect(elf.limitations).toContain(
      "A GNU linker -R operand with an ELF runtime token may name either a symbol file or a runtime search path; its build-host applicability is unknown.",
    );
  });
});

describe("ReleaseExposureService Go paths", () => {
  it("counts all Go paths even after the report sample fills", async () => {
    const paths = Array.from(
      { length: 9 },
      (_, index) => `/build/include-${String(index)}`,
    );
    const report = await goReport(
      goModule([
        { key: "-gcflags", value: paths.map((path) => `-I=${path}`).join(" ") },
      ]),
    );
    const check = report.checks.find((item) => item.id === "go.build_paths");
    expect(check).toMatchObject({
      status: "exposed",
      observation: { counts: { paths: 9 }, samples: paths.slice(0, 8) },
    });
  });

  it("reports Go paths retained in cgo and linker flags", async () => {
    const report = await goReport(
      goModule([
        { key: "CGO_ENABLED", value: "1" },
        { key: "CGO_CFLAGS", value: "-O2 -I/home/ci/private/include" },
        { key: "CGO_LDFLAGS", value: "-L/opt/vendor/lib -Wl,-rpath,/opt/run" },
        { key: "-ldflags", value: "-X main.root=/srv/build -s -w" },
        { key: "vcs.revision", value: "/not/a/flag/setting" },
      ]),
    );
    const check = report.checks.find((item) => item.id === "go.build_paths");
    expect(check?.status).toBe("exposed");
    expect(check?.observation.samples).toEqual([
      "/home/ci/private/include",
      "/opt/vendor/lib",
      "/opt/run",
      "/srv/build",
    ]);
    expect(
      await goStatus(
        goModule([
          { key: "CGO_CFLAGS", value: "-O2 -g" },
          { key: "-ldflags", value: "-X main.url=https://x.test/y -X a=1/2" },
          { key: "-trimpath", value: "true" },
        ]),
      ),
    ).toBe("not_observed");
  });

  it("counts filesystem paths and leaves module import paths unexposed", async () => {
    const trimmed = await goStatus({
      ...goModule([]),
      main: {
        path: "github.com/acme/app",
        version: "v1.0.0",
        sum: null,
        replacement: null,
      },
      dependencies: [
        {
          path: "github.com/acme/dep",
          version: "v1.2.3",
          sum: null,
          replacement: null,
        },
      ],
    });
    expect(trimmed).toBe("not_observed");
    const rooted = await goStatus({
      ...goModule([]),
      main: {
        path: "github.com/acme/app",
        version: "v1.0.0",
        sum: null,
        replacement: {
          path: "/Users/dev/main.go",
          version: "v0.0.0",
          sum: null,
        },
      },
    });
    expect(rooted).toBe("exposed");
  });

  it.each([null, "/Users/dev/main.go"])(
    "preserves incomplete Go metadata with decoded path %s",
    async (path) => {
      const limitation = "A replacement-path record could not be decoded.";
      const report = await goReport(
        {
          ...goModule([]),
          path,
          unparsed_lines: ["=> undecoded replacement"],
          complete: false,
        },
        [limitation],
      );
      const check = report.checks.find((item) => item.id === "go.build_paths");
      expect(check).toMatchObject({
        status: path === null ? "unknown" : "exposed",
        confidence: path === null ? "inferred" : "observed",
        observation: { counts: { paths: path === null ? 0 : 1 } },
      });
      if (path !== null) expect(check?.observation.samples).toContain(path);
      expect(report.limitations).toContain(limitation);
    },
  );
});

const FILE = `dsf_${"cd".repeat(32)}`;
const CANDIDATE = `dsc_${"ef".repeat(32)}`;

const electronDesktopReport = () => ({
  ...nativeDesktopReport(),
  root: {
    ...nativeDesktopReport().root,
    path: "/work/app",
    canonical_path: "/work/app",
  },
  files: [
    {
      file_id: FILE,
      path: "resources/app.asar",
      local_path: "/work/app/resources/app.asar",
      kind: "file" as const,
      bytes: 10,
      identity: null,
      read_status: "not-selected" as const,
      ranges: [],
      facts: [],
      issues: [],
    },
  ],
  candidates: [
    {
      candidate_id: CANDIDATE,
      family: "electron" as const,
      confidence: "derived" as const,
      basis_file_ids: [FILE],
      rationale: "resources/app.asar",
    },
  ],
});

const electronLayouts = (
  paths: readonly string[],
  {
    path = "/work/app",
    canonical = "/work/app",
    separator = "/",
  }: {
    readonly path?: string;
    readonly canonical?: string;
    readonly separator?: string;
  } = {},
) => {
  const report = electronDesktopReport();
  const files = paths.map((file, index) => ({
    ...report.files[0],
    file_id: `dsf_${String(index).repeat(64)}`,
    path: file,
    local_path: [canonical, ...file.split("/")].join(separator),
  }));
  return ok(
    evidence({
      ...report,
      root: { ...report.root, path, canonical_path: canonical },
      files,
      candidates:
        files.length === 0
          ? []
          : [
              {
                ...report.candidates[0],
                basis_file_ids: files.map((file) => file.file_id),
              },
            ],
    }),
  );
};

const nativeDesktopReport = () => ({
  root: {
    path: "/work/Native.app",
    canonical_path: "/work/Native.app",
    namespace_id: `dsr_${"ab".repeat(32)}`,
    identity: { device: "1", inode: "2" },
    snapshot_sha256: SHA,
    identity_scope: "examined-metadata-and-read-ranges",
  },
  files: [],
  omissions: [],
  candidates: [],
  components: [],
  next_probes: [],
  deferred_probes: [],
  coverage: {
    status: "complete-within-scan",
    entries_examined: 1,
    files_probed: 0,
    bytes_read: 0,
    symlinks_not_followed: 0,
    special_entries_omitted: 0,
    limits: { max_entries: 20_000, max_probe_bytes: 8 * 1024 * 1024 },
  },
  limitations: [],
});

const slice = (
  index: number,
  {
    sentinels = 1,
    wireVersion = 1,
    fuses = 6,
    state = ELECTRON_FUSE_STATE_BYTES.disabled,
  }: {
    readonly sentinels?: number;
    readonly wireVersion?: number;
    readonly fuses?: number;
    readonly state?: number;
  } = {},
): ElectronFuseSlice => ({
  index,
  file_offset: index * 256,
  size: 128,
  architecture: index === 0 ? "arm64" : "x86_64",
  sentinel_count: sentinels,
  sentinels:
    sentinels === 0
      ? []
      : [
          {
            sentinel_offset: index * 256,
            wire_version: wireVersion,
            declared_length: fuses,
            complete: true,
            fuses: Array.from({ length: fuses }, (_, fuse) => ({
              index: fuse,
              name: electronFuseName(wireVersion, fuse),
              state: electronFuseState(state),
              raw_byte: state,
            })),
          },
        ],
});

const fuseReport = (
  slices: readonly ElectronFuseSlice[],
  artifact: Partial<ElectronFuseReport["artifact"]> = {},
) => {
  const container = slices.length > 1 ? "mach-o-universal" : "mach-o";
  return {
    artifact: {
      selected_path: "/work/app",
      resolved_path: "/work/app",
      sha256: SHA,
      bytes: 4096,
      format: container,
      ...artifact,
    },
    slices,
    ...describeElectronFuseFindings(slices, container),
  };
};

const goStatus = async (
  module: NonNullable<GoBinary["build_info"]>["module"],
): Promise<string | undefined> =>
  (await goReport(module)).checks.find((check) => check.id === "go.build_paths")
    ?.status;

const goBinaryReport = (
  module: NonNullable<GoBinary["build_info"]>["module"],
  limitations: string[] = [],
): GoBinary => {
  const moduleBytes = Buffer.from("module");
  return {
    artifact: {
      path: "/work/app",
      sha256: SHA,
      bytes: 4096,
    },
    format: "elf",
    architecture: "arm64",
    bits: 64,
    byte_order: "little",
    build_info: {
      header_offset: 0,
      encoding: "inline",
      go_version: "go1.22.0",
      go_version_bytes_base64: "/w==",
      module_text: "module",
      module_bytes_base64: moduleBytes.toString("base64"),
      version_location: { offset: 0, bytes: 1 },
      module_location: { offset: 1, bytes: moduleBytes.length },
      module,
    },
    limitations,
  };
};

const rustBinaryReport = () => ({
  artifact: { path: "/work/app", sha256: SHA, bytes: 4096 },
  format: "elf",
  architecture: "arm64",
  bits: 64,
  byte_order: "little",
  auditable_metadata: {
    section_name: ".dep-v0",
    file_offset: 0,
    section_bytes: 32,
    compressed_bytes: 32,
    uncompressed_bytes: 64,
    format_version: 1,
    packages: [
      {
        name: "serde",
        version: "1.0.0",
        source: "crates.io",
        kind: "runtime",
        dependencies: [],
        features: null,
        root: true,
      },
    ],
    root_package_index: 0,
    dependency_edges: [],
    cyclic_dependency_indices: [],
  },
  rustc_commit: null,
  limitations: [],
});

const goReport = async (
  module: NonNullable<GoBinary["build_info"]>["module"],
  limitations: string[] = [],
  format: "elf" | "mach-o" = "elf",
) => {
  const { service, goBinaries } = owners(
    scan({ native_images: [{ path: "/work/app", format }] }),
  );
  goBinaries.inspect.mockResolvedValue(
    ok(evidence(goBinaryReport(module, limitations))),
  );
  const result = await service.inspect({ path: "/work/app" });
  if (!result.ok) throw result.error;
  return releaseExposureReportSchema.parse(result.value.normalized_result);
};

describe("ReleaseExposureService undecoded metadata", () => {
  const statuses = async (undecodedContent: boolean) => {
    const { service, goBinaries, rustBinaries } = owners(
      scan({ native_images: [{ path: "/work/app", format: "elf" }] }),
    );
    for (const [owner, operation] of [
      [goBinaries, "inspect_go_binary"],
      [rustBinaries, "inspect_rust_binary"],
    ] as const)
      owner.inspect.mockResolvedValue(
        err(
          unsupportedTarget(
            operation,
            "/work/app",
            "fixture",
            "Compressed section",
            { undecodedContent },
          ),
        ),
      );
    const result = await service.inspect({ path: "/work/app" });
    if (!result.ok) throw result.error;
    const { checks, coverage } = releaseExposureReportSchema.parse(
      result.value.normalized_result,
    );
    return (["go.build_paths", "rust.dependency_metadata"] as const).map((id) =>
      coverage.inapplicable_checks.includes(id)
        ? "inapplicable"
        : checks.find((check) => check.id === id)?.status,
    );
  };

  it("stays unknown when the image holds metadata it cannot decode", async () => {
    expect(await statuses(true)).toEqual(["unknown", "unknown"]);
  });

  it("stays not applicable when the target itself is unsupported", async () => {
    expect(await statuses(false)).toEqual(["inapplicable", "inapplicable"]);
  });
});

it("drops a released typed resource even while another owner remains unconfirmed", async () => {
  const { service, desktop, goBinaries } = owners(scan());
  const typed = new ProviderCleanupError("desktop", ["desktop-root"], {});
  const opaque = new Error("cannot confirm Go owner closed");
  desktop.close.mockRejectedValue(typed);
  goBinaries.close.mockRejectedValue(opaque);
  const failure = await service.close().catch((cause: unknown) => cause);
  if (!(failure instanceof ProviderCleanupError))
    throw new Error("expected typed aggregate");
  expect(failure.cause).toBeInstanceOf(AggregateError);
  if (!(failure.cause instanceof AggregateError))
    throw new Error("Expected both owner rejections.");
  expect(failure.cause.errors).toEqual([typed, opaque]);
  expect(failure.diagnostics).toMatchObject({
    failures: [
      { owner: "desktop" },
      {
        owner: "go binaries",
        failure: { message: "cannot confirm Go owner closed" },
      },
    ],
  });
  expect(failure.cleanupResources).toEqual(["desktop-root"]);
  expect(failure.cleanupIncomplete).toBe(true);
  releaseOwnedCleanup(typed);
  expect(failure.cleanupIncomplete).toBe(true);
  expect(failure.cleanupResources).toEqual([]);
});
