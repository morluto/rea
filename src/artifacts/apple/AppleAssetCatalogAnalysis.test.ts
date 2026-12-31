import { createDeferred } from "../../../tests/fixtures/deferred.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createHash } from "node:crypto";
import { access, mkdir, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { spawnFailure } from "../../../tests/support/process/spawnFailure.js";
import { processHasStopped } from "../../../tests/support/process/observePosixProcess.js";
import { OwnedCommandFailure } from "../../process/OwnedCommand.js";
import { spawnOwnedProviderProcess } from "../../process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../process/ProcessOwnership.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../../resources/ArtifactResourceScope.js";
import { encodeNibArchiveFixture } from "./NibArchive.fixture.js";
import type { analyzeInterfaceBuilderBundle } from "./InterfaceBuilderAnalysis.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import {
  AnalysisError,
  primaryAnalysisError,
} from "../../domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { runWithAnalysisOperationSnapshot } from "../../domain/analysisOperationSnapshot.js";
import {
  DEFAULT_ASSETUTIL_OUTPUT_BYTES,
  MAX_ASSETUTIL_OUTPUT_BYTES,
} from "../../domain/apple/appleAssetCatalog.js";
import {
  analyzeAppleAssetCatalogs,
  collectInterfaceBuilderResourceKeys,
  type AssetUtilLauncher,
} from "./AppleAssetCatalogAnalysis.js";
import { waitFor } from "../../../tests/support/testWait.js";
import {
  InternalInvariantError,
  invariantViolation,
} from "../../domain/internalInvariant.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";

const analyzeFixtureCatalogs = (
  bundlePath: string,
  runAssetUtil: NonNullable<
    Parameters<typeof analyzeAppleAssetCatalogs>[0]["runAssetUtil"]
  >,
) =>
  analyzeAppleAssetCatalogs({
    bundlePath,
    targetSha256: "a".repeat(64),
    environment: {},
    runAssetUtil,
  });

const noInterfaceBuilder = async () =>
  ({
    graph: { nodes: [], truncated: false, coverage: [] },
  }) as unknown as Awaited<ReturnType<typeof analyzeInterfaceBuilderBundle>>;

const standInAssetUtil = (
  script: string,
  ...scriptArguments: string[]
): AssetUtilLauncher & { readonly pids: number[] } => {
  const pids: number[] = [];
  const launcher: AssetUtilLauncher = async (options) => {
    const spawned = await spawnOwnedProviderProcess({
      ...options,
      command: process.execPath,
      arguments: ["-e", script, "--", ...scriptArguments, ...options.arguments],
      expectedCommand: process.execPath,
    });
    if (spawned.process.pid !== undefined) pids.push(spawned.process.pid);
    return spawned;
  };
  return Object.assign(launcher, { pids });
};

const assetUtilCommandFailure = (
  reason: OwnedCommandFailure["reason"],
  output: {
    readonly stdout?: string;
    readonly stderr: string;
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly truncated?: boolean;
    readonly stopRequested?: boolean;
    readonly collectionFailure?: boolean;
  },
): OwnedCommandFailure => {
  const stream = (text: string) => ({
    text,
    bytes: Buffer.byteLength(text),
    observedBytes: Buffer.byteLength(text),
  });
  return new OwnedCommandFailure(
    reason,
    "Command failed; inspect its exit status and diagnostics.",
    {
      stdout: stream(output.stdout ?? ""),
      stderr: stream(output.stderr),
      exitCode: output.exitCode,
      signal: output.signal,
      ...(output.truncated === true ? { diagnosticTruncated: true } : {}),
      ...(output.stopRequested === true ? { stopRequested: true } : {}),
    },
    null,
    { collectionFailure: output.collectionFailure === true },
  );
};

describe("Apple asset catalog traversal coverage", () => {
  it.for([false, true])(
    "retains catalog traversal coverage with invalid-byte entries: %s",
    async (invalidName, context) => {
      if (invalidName && process.platform !== "linux") context.skip();
      const bundle = await createTestTempDirectory("rea-asset-traversal-");
      if (invalidName)
        await writeFile(
          Buffer.concat([Buffer.from(`${bundle}/`), Buffer.from([0xff])]),
          "unrepresented",
        );
      const result = await analyzeFixtureCatalogs(bundle, async () => {
        throw new Error("no catalog was admitted");
      });
      expect(result.inventory_coverage).toEqual({
        scope: "container-entries",
        status: invalidName ? "unknown" : "complete",
      });
      if (invalidName)
        expect(result.limitations).toContainEqual(
          expect.stringContaining("not valid UTF-8"),
        );
    },
  );

  it("keeps represented symlinks distinct from catalog-target inspection", async () => {
    const bundle = await createTestTempDirectory("rea-asset-subtree-");
    await symlink("unexamined", join(bundle, "Resources"));
    const result = await analyzeFixtureCatalogs(bundle, async () => "[]");
    expect(result.inventory_coverage.status).toBe("complete");
    expect(result.catalog_coverage).toMatchObject({ status: "unknown" });
    expect(result.resource_key_coverage).toMatchObject({ status: "unknown" });
    expect(result.limitations).toContainEqual(
      expect.stringContaining("catalogs beneath them may remain uninspected"),
    );
  });
});

describe("Apple asset catalog application workflow", () => {
  it("joins only explicit resource-key fields with archive provenance", () => {
    expect(
      collectInterfaceBuilderResourceKeys([
        {
          id: "ib:Main.nib:object:2",
          kind: "resource",
          name: "Decorative image",
          attributes: {
            imageName: "Toolbar",
            title: "not-an-asset-key",
            image: 42,
            nibValues: {
              title: "not-an-asset-key",
              imageName: { value: "not-a-scalar" },
              image: 42,
              assetName: "",
              nested: { NSImageName: "not-a-direct-field" },
            },
          },
          evidence: [
            {
              artifact_path: "Contents/Resources/Main.nib",
              artifact_sha256: "d".repeat(64),
            },
          ],
        },
        {
          id: "ib:Main.nib:object:3",
          kind: "control",
          name: "Toolbar",
          attributes: { NSImageName: "Toolbar", imageName: "Toolbar" },
          evidence: [
            {
              artifact_path: "Contents/Resources/Main.nib",
              artifact_sha256: "d".repeat(64),
            },
          ],
        },
      ]),
    ).toEqual([
      {
        sourceNodeId: "ib:Main.nib:object:2",
        sourcePath: "Contents/Resources/Main.nib",
        sourceArchiveSha256: "d".repeat(64),
        field: "imageName",
        key: "Toolbar",
      },
    ]);
  });

  it.each([0, 1, 5])(
    "reports an app without compiled catalogs as empty at offset %i",
    async (offset) => {
      const bundle = await createTestTempDirectory("rea-asset-catalog-absent-");
      await mkdir(join(bundle, "Contents", "Resources"), { recursive: true });
      await writeFile(join(bundle, "Contents", "Resources", "icon.icns"), "");
      await mkdir(join(bundle, "Contents", "Resources", "NotAssets.car"));
      await writeFile(
        join(bundle, "Contents", "Resources", "OldAssets.car"),
        "",
      );
      const result = await analyzeAppleAssetCatalogs({
        environment: {},
        bundlePath: bundle,
        targetSha256: "a".repeat(64),
        page: { offset },
        runAssetUtil: () => {
          throw new Error("assetutil must not run without a catalog");
        },
      });
      expect(result).toMatchObject({
        catalogs: [],
        total_records: 0,
        offset,
        limit: 1_000,
        records: [],
        resource_key_matches: [],
        next_offset: null,
        truncated: false,
      });
      expect(result.limitations).toContainEqual(
        expect.stringMatching(
          /Assets\.car.*symlinks.*not followed.*unmatched/iu,
        ),
      );
    },
  );

  it("does not report absence when the only catalog entry is a symlink", async () => {
    const bundle = await createTestTempDirectory("rea-asset-catalog-link-");
    const resources = join(bundle, "Contents", "Resources");
    await mkdir(resources, { recursive: true });
    await writeFile(join(bundle, "outside.car"), "catalog");
    await symlink("../../outside.car", join(resources, "Assets.car"));
    const rejected = await analyzeFixtureCatalogs(bundle, () =>
      Promise.resolve("[]"),
    ).catch((cause: unknown) => cause);
    expect(rejected).toBeInstanceOf(ArtifactReaderFailure);
    expect(rejected).toMatchObject({
      reason: "path",
      message: expect.stringContaining(
        "Contents/Resources/Assets.car (symlink)",
      ),
    });
  });

  it("discloses skipped catalog entries beside inspected catalogs", async () => {
    const bundle = await createTestTempDirectory("rea-asset-catalog-mixed-");
    const resources = join(bundle, "Contents", "Resources");
    await mkdir(join(resources, "Nested"), { recursive: true });
    await writeFile(join(resources, "Assets.car"), "catalog");
    await symlink("../Assets.car", join(resources, "Nested", "Assets.car"));
    const result = await analyzeFixtureCatalogs(bundle, () =>
      Promise.resolve("[]"),
    );
    expect(result.catalogs.map(({ path }) => path)).toEqual([
      "Contents/Resources/Assets.car",
    ]);
    expect(result.catalog_coverage).toEqual({
      status: "partial",
      reason: "catalog_entries_uninspected",
    });
    expect(result.resource_key_coverage.status).toBe("partial");
    expect(result.limitations).toContainEqual(
      expect.stringContaining("Contents/Resources/Nested/Assets.car (symlink)"),
    );
    expect(result.limitations).not.toContainEqual(
      expect.stringContaining("No compiled Assets.car catalog"),
    );
  });

  it("inspects a catalog larger than 64 MiB", async () => {
    const bundle = await createTestTempDirectory("rea-asset-catalog-large-");
    const resources = join(bundle, "Contents", "Resources");
    await mkdir(resources, { recursive: true });
    const catalog = join(resources, "Assets.car");
    await writeFile(catalog, "");
    await truncate(catalog, 64 * 1024 * 1024 + 1);
    const result = await analyzeFixtureCatalogs(bundle, () =>
      Promise.resolve(JSON.stringify([{ Name: "Toolbar" }])),
    );
    expect(result.catalogs).toMatchObject([
      {
        path: "Contents/Resources/Assets.car",
        sha256:
          "91990977345985aaf03af1358f4f989d7eaf985b58529efb72f613c588f6599a",
      },
    ]);
    expect(result.catalog_coverage.status).toBe("complete");
  });
});

it.skipIf(process.platform === "win32")(
  "qualifies UI resource joins when a symlinked nib was not decoded",
  async () => {
    const bundle = await createTestTempDirectory("rea-asset-ui-symlink-");
    const resources = join(bundle, "Contents", "Resources");
    await mkdir(resources, { recursive: true });
    await writeFile(
      join(resources, "Panel.data"),
      encodeNibArchiveFixture({
        classes: ["NSView"],
        objects: [{ classIndex: 0, values: { title: "Panel" } }],
      }),
    );
    await symlink("Panel.data", join(resources, "Panel.nib"));
    const result = await analyzeFixtureCatalogs(bundle, () => {
      throw new Error("No catalog is present");
    });
    expect(result.limitations).toContainEqual(
      expect.stringMatching(
        /resource-key joins.*incomplete.*object inventory.*incomplete/iu,
      ),
    );
  },
);

it.each([0, 1, 5])(
  "keeps an empty assetutil inventory complete at offset %i",
  async (offset) => {
    const bundle = await createTestTempDirectory("rea-asset-catalog-empty-");
    const resources = join(bundle, "Contents", "Resources");
    await mkdir(resources, { recursive: true });
    await writeFile(join(resources, "Assets.car"), "inert catalog fixture");
    const result = await analyzeAppleAssetCatalogs({
      environment: {},
      bundlePath: bundle,
      targetSha256: "a".repeat(64),
      page: { offset, limit: 2 },
      runAssetUtil: () => Promise.resolve("[]"),
    });
    expect(result).toMatchObject({
      total_records: 0,
      offset,
      limit: 2,
      records: [],
      next_offset: null,
      truncated: false,
    });
  },
);

it.each([1, 2])(
  "joins NIBArchive keys against %i supplied assetutil renditions",
  async (count) => {
    const bundle = await createTestTempDirectory("rea-asset-nib-join-");
    const resources = join(bundle, "Contents", "Resources");
    await mkdir(resources, { recursive: true });
    const archive = encodeNibArchiveFixture({
      classes: ["NSIBObjectData", "NSImageView", "NSImage", "NSString"],
      objects: [
        { classIndex: 0, values: { NSRoot: { ref: 1 } } },
        { classIndex: 1, values: { image: { ref: 2 } } },
        { classIndex: 2, values: { NSImageName: { ref: 3 } } },
        { classIndex: 3, values: { "NS.bytes": "Toolbar" } },
      ],
    });
    await writeFile(join(resources, "Panel.nib"), archive);
    await writeFile(join(resources, "Assets.car"), "inert catalog fixture");
    const result = await analyzeFixtureCatalogs(bundle, () =>
      Promise.resolve(
        JSON.stringify(
          Array.from({ length: count }, (_, index) => ({
            Name: "Toolbar",
            RenditionName: `toolbar-${String(index)}.png`,
          })),
        ),
      ),
    );
    expect(result.resource_key_matches).toHaveLength(1);
    expect(result.resource_key_matches[0]).toMatchObject({
      field: "NSImageName",
      key: "Toolbar",
      status: count === 1 ? "matched" : "ambiguous",
      source_path: "Contents/Resources/Panel.nib",
      source_archive_sha256: createHash("sha256").update(archive).digest("hex"),
      renditions: Array.from({ length: count }, (_, index) =>
        expect.objectContaining({
          record_index: index,
          rendition_name: `toolbar-${String(index)}.png`,
        }),
      ),
    });
  },
);

it("joins UIKit NIBArchive image placeholders by their resource name", async () => {
  const bundle = await createTestTempDirectory("rea-asset-uikit-nib-join-");
  const resources = join(bundle, "Contents", "Resources");
  await mkdir(resources, { recursive: true });
  const archive = encodeNibArchiveFixture({
    classes: [
      "NSObject",
      "NSArray",
      "UIImageView",
      "UIImageNibPlaceholder",
      "NSString",
    ],
    objects: [
      { classIndex: 0, values: { UINibTopLevelObjectsKey: { ref: 1 } } },
      {
        classIndex: 1,
        values: [
          ["NSInlinedValue", true],
          ["UINibEncoderEmptyKey", { ref: 2 }],
          ["UINibEncoderEmptyKey", { ref: 5 }],
        ],
      },
      { classIndex: 2, values: { UIImage: { ref: 3 } } },
      {
        classIndex: 3,
        values: {
          UIResourceName: { ref: 4 },
          UISystemSymbolResourceName: null,
        },
      },
      { classIndex: 4, values: { "NS.bytes": "PasscodeEntryNone" } },
      { classIndex: 2, values: { UIImage: { ref: 6 } } },
      {
        classIndex: 3,
        values: {
          UIResourceName: { ref: 7 },
          UISystemSymbolResourceName: { ref: 7 },
        },
      },
      { classIndex: 4, values: { "NS.bytes": "plus.circle" } },
    ],
  });
  await writeFile(join(resources, "Pin.nib"), archive);
  await writeFile(join(resources, "Assets.car"), "inert catalog fixture");
  const result = await analyzeFixtureCatalogs(bundle, () =>
    Promise.resolve(
      JSON.stringify([
        { Name: "PasscodeEntryNone", RenditionName: "PasscodeEntryNone.pdf" },
      ]),
    ),
  );
  const source = {
    field: "UIResourceName",
    source_path: "Contents/Resources/Pin.nib",
    source_archive_sha256: createHash("sha256").update(archive).digest("hex"),
  };
  expect(result.resource_key_matches).toEqual([
    expect.objectContaining({
      ...source,
      key: "PasscodeEntryNone",
      status: "matched",
      renditions: [
        expect.objectContaining({
          record_index: 0,
          rendition_name: "PasscodeEntryNone.pdf",
        }),
      ],
    }),
    expect.objectContaining({
      ...source,
      key: "plus.circle",
      status: "unmatched",
      renditions: [],
    }),
  ]);
});

it("keeps recognized image fields on NIBArchive controls out of resource joins", async () => {
  const bundle = await createTestTempDirectory("rea-asset-nib-control-");
  const resources = join(bundle, "Contents", "Resources");
  await mkdir(resources, { recursive: true });
  await writeFile(
    join(resources, "Panel.nib"),
    encodeNibArchiveFixture({
      classes: ["NSIBObjectData", "NSButton", "NSString"],
      objects: [
        { classIndex: 0, values: { NSRoot: { ref: 1 } } },
        { classIndex: 1, values: { NSImageName: { ref: 2 } } },
        { classIndex: 2, values: { "NS.bytes": "Toolbar" } },
      ],
    }),
  );
  await writeFile(join(resources, "Assets.car"), "inert catalog fixture");
  const result = await analyzeFixtureCatalogs(bundle, () =>
    Promise.resolve(JSON.stringify([{ Name: "Toolbar" }])),
  );
  expect(result.resource_key_matches).toEqual([]);
});

describe("Apple asset catalog and Interface Builder concurrency", () => {
  const catalogBundle = async () => {
    const bundle = await createTestTempDirectory("rea-asset-catalog-ib-");
    const resources = join(bundle, "Contents", "Resources");
    await mkdir(resources, { recursive: true });
    await writeFile(join(resources, "Assets.car"), "catalog");
    return bundle;
  };
  const emptyGraph = {
    graph: { nodes: [], truncated: false, coverage: [] },
  } as unknown as Awaited<ReturnType<typeof analyzeInterfaceBuilderBundle>>;

  it("keeps the Interface Builder analysis running while catalogs are inspected", async () => {
    const catalogStart = createDeferred<void>();
    const result = await analyzeAppleAssetCatalogs({
      environment: {},
      bundlePath: await catalogBundle(),
      targetSha256: "a".repeat(64),
      analyzeInterfaceBuilder: async () => {
        await catalogStart.promise;
        return emptyGraph;
      },
      runAssetUtil: async () => {
        catalogStart.resolve();
        return "[]";
      },
    });
    expect(result.catalogs).toHaveLength(1);
  });

  it("cancels the Interface Builder analysis and reports a catalog failure", async () => {
    let cancelled = false;
    let settled = false;
    const rejected = await analyzeAppleAssetCatalogs({
      environment: {},
      bundlePath: await catalogBundle(),
      targetSha256: "a".repeat(64),
      analyzeInterfaceBuilder: ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => {
            cancelled = true;
            setImmediate(() => {
              settled = true;
              reject(new Error("interface builder cancelled"));
            });
          });
        }),
      runAssetUtil: () => Promise.reject(new Error("assetutil failed")),
    }).catch((cause: unknown) => cause);
    expect(rejected).toMatchObject({ message: "assetutil failed" });
    expect(cancelled).toBe(true);
    expect(settled).toBe(true);
  });

  it("reports an early Interface Builder failure only after catalogs are inspected", async () => {
    let finishCatalog!: (output: string) => void;
    let catalogStarted = false;
    let settled = false;
    const analysis = analyzeAppleAssetCatalogs({
      environment: {},
      bundlePath: await catalogBundle(),
      targetSha256: "a".repeat(64),
      analyzeInterfaceBuilder: () =>
        Promise.reject(new Error("interface builder failed")),
      runAssetUtil: () => {
        catalogStarted = true;
        return new Promise((resolve) => {
          finishCatalog = resolve;
        });
      },
    }).finally(() => {
      settled = true;
    });
    analysis.catch(() => undefined);
    await waitFor(() => expect(catalogStarted).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    finishCatalog("[]");
    await expect(analysis).rejects.toThrow("interface builder failed");
  });

  it.skipIf(process.platform === "win32")(
    "settles a cancelled assetutil run only after its process exits",
    async () => {
      const bundle = await catalogBundle();
      const work = await createTestTempDirectory("rea-assetutil-stop-");
      const ready = join(work, "ready");
      const exited = join(work, "exited");
      const script = `const fs=require("node:fs");process.on("SIGTERM",()=>{setTimeout(()=>{fs.writeFileSync(process.argv[2],"exited");process.exit(0)},500)});fs.writeFileSync(process.argv[1],"ready");setInterval(()=>{},1000);`;
      const launcher = standInAssetUtil(script, ready, exited);
      const controller = new AbortController();
      let settled: Promise<unknown> | undefined;
      try {
        settled = analyzeAppleAssetCatalogs({
          environment: {},
          bundlePath: bundle,
          targetSha256: "a".repeat(64),
          signal: controller.signal,
          analyzeInterfaceBuilder: async () => emptyGraph,
          assetUtilLauncher: launcher,
          platform: "darwin",
        }).catch((cause: unknown) => cause);
        await waitFor(() => expect(access(ready)).resolves.toBeUndefined());
        controller.abort("stop asset inspection");
        expect(await settled).toMatchObject({
          _tag: "AnalysisCancelledError",
          cause: "stop asset inspection",
        });
        expect(launcher.pids).toHaveLength(1);
        expect(launcher.pids.length).toBeGreaterThan(0);
        for (const pid of launcher.pids)
          expect(await processHasStopped(pid)).toBe(true);
      } finally {
        controller.abort("stop asset inspection");
        await settled;
      }
    },
  );
});

it.skipIf(process.platform === "win32")(
  "reports an assetutil that cannot be launched as unavailable",
  async () => {
    const bundle = await createTestTempDirectory("rea-assetutil-launch-");
    await mkdir(join(bundle, "Contents", "Resources"), { recursive: true });
    await writeFile(
      join(bundle, "Contents", "Resources", "Assets.car"),
      "catalog",
    );
    const missing = join(
      await createTestTempDirectory("rea-assetutil-missing-"),
      "assetutil",
    );
    let launches = 0;
    await expect(
      analyzeAppleAssetCatalogs({
        environment: {},
        bundlePath: bundle,
        targetSha256: "a".repeat(64),
        analyzeInterfaceBuilder: noInterfaceBuilder,
        assetUtilLauncher: (options) => {
          launches++;
          return spawnOwnedProviderProcess({ ...options, command: missing });
        },
        platform: "darwin",
      }),
    ).rejects.toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      reason: "macOS assetutil is unavailable",
      cause: { code: "ENOENT" },
      diagnostics: { catalog_path: "Contents/Resources/Assets.car" },
    });
    expect(launches).toBe(1);
  },
);

it.each([
  ["EAGAIN", "processes"],
  ["EMFILE", "file-descriptors"],
])(
  "reports a host that lacks capacity to launch assetutil (%s) as a retryable constraint",
  async (code, resource) => {
    const bundle = await createTestTempDirectory("rea-assetutil-capacity-");
    await mkdir(join(bundle, "Contents", "Resources"), { recursive: true });
    await writeFile(
      join(bundle, "Contents", "Resources", "Assets.car"),
      "catalog",
    );
    await expect(
      analyzeAppleAssetCatalogs({
        environment: {},
        bundlePath: bundle,
        targetSha256: "a".repeat(64),
        analyzeInterfaceBuilder: noInterfaceBuilder,
        assetUtilLauncher: async () => {
          throw spawnFailure(code, "/usr/bin/assetutil");
        },
        platform: "darwin",
      }),
    ).rejects.toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      retryable: true,
      reportedLimits: { spawn_error: code, exhausted_resource: resource },
      diagnostics: {
        catalog_path: "Contents/Resources/Assets.car",
        boundary: "host-capacity",
        system_code: code,
      },
    });
  },
);

describe("assetutil process cleanup", () => {
  const withheldCleanup = async (onRefusedCleanup?: () => void) => {
    const bundle = await createTestTempDirectory("rea-assetutil-cleanup-");
    await writeFile(join(bundle, "Assets.car"), "catalog");
    let mayClean = false;
    let launches = 0;
    const standIn = standInAssetUtil('process.stdout.write("[]");');
    const resources = new ArtifactResourceScope();
    onTestFinished(async () => {
      mayClean = true;
      await resources.close();
    });
    const inspect = (signal?: AbortSignal) =>
      analyzeAppleAssetCatalogs({
        ...(signal === undefined ? {} : { signal }),
        environment: {},
        bundlePath: bundle,
        targetSha256: "a".repeat(64),
        resources,
        analyzeInterfaceBuilder: noInterfaceBuilder,
        assetUtilLauncher: async (options) => {
          launches++;
          const spawned = await standIn(options);
          return {
            ...spawned,
            cleanup: async () => {
              if (mayClean) return cleanupOwnedProcessGroup(spawned.ownership);
              onRefusedCleanup?.();
              return {
                cleaned: false,
                reason: "assetutil process owner remains unverified",
              };
            },
          };
        },
        platform: "darwin",
      });
    return {
      inspect,
      resources,
      launches: () => launches,
      allowCleanup: () => {
        mayClean = true;
      },
    };
  };

  it.skipIf(process.platform === "win32")(
    "retains an unproven assetutil process cleanup for a later retry",
    async () => {
      const f = await withheldCleanup();
      const failure = await f.inspect().catch((cause: unknown) => cause);
      if (!(failure instanceof AnalysisError)) throw failure;
      expect(failure).toBeInstanceOf(ProviderCleanupError);
      expect(failure.cleanupIncomplete).toBe(true);
      expect(projectAnalysisError(failure)).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          operation: "inspect_asset_catalog",
          captured_output: { stdout: "[]", exit_code: 0 },
          resources: expect.arrayContaining([
            expect.stringMatching(/^process-group:\d+$/u),
          ]),
          diagnostics: {
            reason: "assetutil process owner remains unverified",
          },
        },
      });
      expect(failure.cleanupResources).toContainEqual(
        expect.stringMatching(/^process-group:\d+$/u),
      );
      expect(f.resources.hasPending).toBe(true);
      expect(f.resources.cleanupResources).toEqual(failure.cleanupResources);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a cancellation during refused assetutil cleanup through the retry",
    async () => {
      const controller = new AbortController();
      const reason = { caller: "stop during assetutil cleanup" };
      const f = await withheldCleanup(() => controller.abort(reason));
      const failure = await f
        .inspect(controller.signal)
        .catch((cause: unknown) => cause);
      if (!(failure instanceof AnalysisError)) throw failure;
      const cancelled = primaryAnalysisError(failure);
      expect(cancelled).toBeInstanceOf(AnalysisCancelledError);
      expect(cancelled.cause).toBe(reason);
      expect(projectAnalysisError(failure)).toMatchObject({
        category: "cancelled",
        details: { cleanup: "incomplete" },
      });
      expect(failure.cleanupIncomplete).toBe(true);
      expect(f.resources.hasPending).toBe(true);
      f.allowCleanup();
      await f.resources.close();
      expect(failure.cleanupIncomplete).toBe(false);
      expect(f.resources.hasPending).toBe(false);
      expect(primaryAnalysisError(failure)).toBe(cancelled);
    },
  );

  it.skipIf(process.platform === "win32")(
    "releases a retained assetutil cleanup before the next inspection launches",
    async () => {
      const f = await withheldCleanup();
      const first = await f.inspect().catch((cause: unknown) => cause);
      if (!(first instanceof AnalysisError)) throw first;
      expect(first.cleanupIncomplete).toBe(true);
      await expect(f.inspect()).rejects.toMatchObject({
        reason: "unavailable",
        cleanup: { resources: first.cleanupResources },
      });
      expect(f.launches()).toBe(1);
      f.allowCleanup();
      const retried = await f.inspect();
      expect(retried.catalogs).toHaveLength(1);
      expect(f.launches()).toBe(2);
      expect(first.cleanupIncomplete).toBe(false);
      expect(f.resources.hasPending).toBe(false);
    },
  );
});

it("joins the Interface Builder cleanup failure to a catalog defect", async () => {
  const bundle = await createTestTempDirectory("rea-asset-catalog-defect-");
  await mkdir(join(bundle, "Contents", "Resources"), { recursive: true });
  await writeFile(
    join(bundle, "Contents", "Resources", "Assets.car"),
    "catalog",
  );
  const retained = join(bundle, "Contents", "Resources", "Main.nib");
  const rejected = await analyzeAppleAssetCatalogs({
    environment: {},
    bundlePath: bundle,
    targetSha256: "a".repeat(64),
    analyzeInterfaceBuilder: ({ signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () =>
          reject(
            new ArtifactReaderFailure("io", "reader close failed", {
              cleanup: { reason: "close failed", resources: [retained] },
            }),
          ),
        );
      }),
    runAssetUtil: () =>
      Promise.reject(invariantViolation("Catalog plan is missing")),
  }).catch((cause: unknown) => cause);
  expect(rejected).toBeInstanceOf(ProviderAdapterError);
  if (!(rejected instanceof ProviderAdapterError))
    throw new Error("expected an adapter failure");
  expect(rejected.cleanupPrimary).toBeInstanceOf(ProviderAdapterError);
  expect(rejected.cleanupPrimary?.cause).toBeInstanceOf(InternalInvariantError);
  expect(rejected.cleanupIncomplete).toBe(true);
  expect(rejected.cleanupResources).toContain(retained);
});

it.each(["not json", "{}", "[null]"])(
  "preserves successful assetutil output failures for %s",
  async (output) => {
    const bundle = await createTestTempDirectory("rea-asset-output-");
    await writeFile(join(bundle, "Assets.car"), "inert catalog");
    await expect(
      analyzeFixtureCatalogs(bundle, async () => output),
    ).rejects.toMatchObject({
      _tag: "AnalysisOutputError",
      reason: expect.stringContaining("Assets.car"),
      diagnostics: { catalog_path: "Assets.car" },
      capturedOutput: { stdout: output, exit_code: 0 },
    });
  },
);
it.each([
  ["timeout", "AnalysisTimeoutError"],
  ["output-limit", "AnalysisResourceConstraintError"],
  ["process", "AnalysisOutputError"],
] as const)(
  "preserves assetutil command failure %s and diagnostics",
  async (reason, tag) => {
    const bundle = await createTestTempDirectory("rea-asset-command-");
    await writeFile(join(bundle, "Assets.car"), "inert catalog");
    const cause = assetUtilCommandFailure(reason, {
      stderr: "specific catalog diagnostic",
      exitCode: reason === "process" ? 1 : null,
      signal: reason === "timeout" ? "SIGKILL" : null,
    });
    await expect(
      analyzeFixtureCatalogs(bundle, async () => {
        throw cause;
      }),
    ).rejects.toMatchObject({
      _tag: tag,
      cause,
      diagnostics: { catalog_path: "Assets.car" },
      capturedOutput: { stderr: "specific catalog diagnostic" },
      ...(reason === "timeout" ? { timeoutMs: 60000 } : {}),
      ...(reason === "output-limit"
        ? {
            limit: {
              parameter: "producer_limits.output_bytes",
              effective_value: DEFAULT_ASSETUTIL_OUTPUT_BYTES,
            },
          }
        : {}),
    });
  },
);

it.each(["reported carutil", "tab-indented carutil", "observed assetutil"])(
  "attributes %s rejection of a readable nested catalog as invalid bytes",
  async (variant) => {
    const bundle = await createTestTempDirectory("rea-asset-rejected-");
    const relativePath =
      "Contents/Resources/Widget bundle/Contents/Resources/Assets.car";
    const path = join(bundle, relativePath);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(
      join(bundle, "Contents/Resources/Assets.car"),
      "valid control",
    );
    await writeFile(path, "truncated catalog");
    const stderr =
      "BOMStreamWithFileAndSys: read: Operation not permitted\n" +
      (variant !== "observed assetutil"
        ? `assetutil Error: Unable to read file at '${path}'\n` +
          `carutil: error:\n${variant === "tab-indented carutil" ? "\t" : "    "}${path} is not a valid AssetCatalog\n`
        : `assetutil: file error error exiting: 'can't read from: '${path}' Undefined error: 0' invalid file\n`);
    const cause = assetUtilCommandFailure("process", {
      stdout: "partial metadata",
      stderr,
      exitCode: 1,
      signal: null,
    });
    const error = await analyzeFixtureCatalogs(bundle, async (selectedPath) => {
      if (selectedPath === path) throw cause;
      return "[]";
    }).catch((failure: unknown) => failure);
    if (!(error instanceof AnalysisError)) throw error;
    expect(error.cause).toBe(cause);
    expect(projectAnalysisError(error)).toMatchObject({
      code: "unsupported_target",
      retryable: false,
      details: {
        operation: "inspect_asset_catalog",
        path,
        reason: expect.stringContaining(relativePath),
        failure_kind: "malformed",
        format: "asset-catalog",
        diagnostics: { catalog_path: relativePath },
        captured_output: {
          stdout: "partial metadata",
          stderr,
          exit_code: 1,
          signal: null,
          truncated: false,
        },
      },
    });
  },
);

it.each([
  "unrecognized text",
  "another catalog",
  "tab-indented another catalog",
  "signal",
  "truncated capture",
  "failed capture",
  "different file-error code",
  "different file-error text",
])("keeps the catalog rejection unknown for %s", async (scenario) => {
  const bundle = await createTestTempDirectory("rea-asset-unknown-rejection-");
  const path = join(bundle, "Assets.car");
  await writeFile(path, "readable catalog");
  const rejectedPath = scenario.includes("another catalog")
    ? `${path}.other`
    : path;
  const stderr =
    scenario === "unrecognized text"
      ? "Operation not permitted; catalog may be invalid"
      : scenario.startsWith("different file-error")
        ? `assetutil: file error error exiting: 'can't read from: '${path}' Undefined error: ${scenario === "different file-error code" ? "13" : "0"}' ${scenario === "different file-error text" ? "access denied" : "invalid file"}\n`
        : `carutil: error:\n${scenario.startsWith("tab-indented") ? "\t" : "    "}${rejectedPath} is not a valid AssetCatalog\n`;
  const cause = assetUtilCommandFailure("process", {
    stderr,
    exitCode: scenario === "signal" ? null : 1,
    signal: scenario === "signal" ? "SIGTERM" : null,
    truncated: scenario === "truncated capture",
    collectionFailure: scenario === "failed capture",
  });
  await expect(
    analyzeFixtureCatalogs(bundle, async () => {
      throw cause;
    }),
  ).rejects.toMatchObject({
    _tag: "AnalysisOutputError",
    reason: expect.stringContaining("Assets.car"),
    cause,
    diagnostics: { catalog_path: "Assets.car" },
    capturedOutput: { stderr },
  });
});

it.each(["Toolbar", "MissingToolbar"])(
  "retains AppKit NSCustomResource image key %s with its archive identity",
  async (name) => {
    const bundle = await createTestTempDirectory("rea-asset-custom-resource-");
    await writeFile(
      join(bundle, "Panel.nib"),
      encodeNibArchiveFixture({
        classes: ["NSIBObjectData", "NSCustomResource", "NSString"],
        objects: [
          { classIndex: 0, values: { NSRoot: { ref: 1 } } },
          {
            classIndex: 1,
            values: { NSClassName: { ref: 2 }, NSResourceName: { ref: 3 } },
          },
          { classIndex: 2, values: { "NS.bytes": "NSImage" } },
          { classIndex: 2, values: { "NS.bytes": name } },
        ],
      }),
    );
    await writeFile(join(bundle, "Assets.car"), "inert catalog");
    const result = await analyzeFixtureCatalogs(bundle, async () =>
      JSON.stringify([{ Name: "Toolbar" }]),
    );
    expect(result.resource_key_matches).toMatchObject([
      {
        field: "NSResourceName",
        key: name,
        source_path: "Panel.nib",
        status: name === "Toolbar" ? "matched" : "unmatched",
      },
    ]);
    expect(result.resource_key_coverage.status).toBe("complete");
  },
);

it("preserves every own JSON metadata field through catalog inspection and page projection", async () => {
  const bundle = await createTestTempDirectory("rea-asset-metadata-members-");
  const catalog = Buffer.from("inert catalog for the output-decoding boundary");
  await writeFile(join(bundle, "Assets.car"), catalog);
  const output =
    '[{"Name":"Toolbar","RenditionName":"Toolbar@2x","__proto__":{"Name":"metadata, not an inherited asset name"},"constructor":"retained constructor metadata","toString":false,"Unknown":{"__proto__":{"value":0}},"Empty":"","Zero":0,"Absent":null}]';
  const result = await analyzeFixtureCatalogs(bundle, async (path) => {
    expect(path).toBe(join(bundle, "Assets.car"));
    return output;
  });
  const expected: unknown = JSON.parse(output);
  expect(result.records.map(({ metadata }) => metadata)).toEqual(expected);
  expect(result.records[0]).toMatchObject({
    asset_name: "Toolbar",
    rendition_name: "Toolbar@2x",
    catalog_path: "Assets.car",
    catalog_sha256: createHash("sha256").update(catalog).digest("hex"),
  });
  const metadata = result.records[0]?.metadata;
  if (metadata === undefined) throw new Error("missing catalog metadata");
  expect(Object.hasOwn(metadata, "__proto__")).toBe(true);
  expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
});

it.skipIf(process.platform === "win32")(
  "retains an exited assetutil failure when cancellation arrives while inherited pipes drain",
  async () => {
    const bundle = await createTestTempDirectory("rea-asset-exit-pipes-");
    await writeFile(join(bundle, "Assets.car"), "inert catalog");
    const exited = join(bundle, "root-exited");
    const release = join(bundle, "release");
    const descendant = [
      'const fs = require("node:fs");',
      "const parent = Number(process.argv[1]);",
      "const timer = setInterval(() => {",
      "  try { process.kill(parent, 0); } catch {",
      `    fs.writeFileSync(${JSON.stringify(exited)}, "");`,
      "  }",
      `  if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.exit(0); }`,
      "}, 10);",
      "setTimeout(() => process.exit(0), 5000).unref();",
    ].join("\n");
    const program = [
      'const { spawn } = require("node:child_process");',
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}, String(process.pid)], { stdio: "inherit" });`,
      "child.unref();",
      'process.stderr.write("specific catalog failure\\n");',
      "process.exit(7);",
    ].join("\n");
    const controller = new AbortController();
    let settled = false;
    const analysis = analyzeAppleAssetCatalogs({
      bundlePath: bundle,
      targetSha256: "a".repeat(64),
      environment: {},
      signal: controller.signal,
      assetUtilLauncher: standInAssetUtil(program),
      platform: "darwin",
    })
      .catch((cause: unknown) => cause)
      .finally(() => {
        settled = true;
      });
    try {
      await waitFor(() => expect(access(exited)).resolves.toBeUndefined());
      expect(settled).toBe(false);
      controller.abort("late cancellation");
      expect(settled).toBe(false);
      await writeFile(release, "");
      expect(await analysis).toMatchObject({
        _tag: "AnalysisOutputError",
        diagnostics: { catalog_path: "Assets.car" },
        capturedOutput: { stderr: "specific catalog failure\n", exit_code: 7 },
      });
    } finally {
      await writeFile(release, "");
      controller.abort();
      await analysis;
    }
  },
);

describe("assetutil producer_limits.output_bytes", () => {
  const outputLimit = (effective: number) => ({
    control_kind: "parameter",
    parameter: "producer_limits.output_bytes",
    effective_value: effective,
    unit: "bytes",
    minimum: 1,
    maximum: MAX_ASSETUTIL_OUTPUT_BYTES,
    default_value: DEFAULT_ASSETUTIL_OUTPUT_BYTES,
    applies_at: "next_call",
  });

  it.skipIf(process.platform === "win32")(
    "refuses one assetutil stream above the selected budget with details.limit",
    async () => {
      const bundle = await createTestTempDirectory("rea-assetutil-output-");
      const resources = join(bundle, "Contents", "Resources");
      await mkdir(resources, { recursive: true });
      await writeFile(join(resources, "Assets.car"), "catalog");
      const launcher = standInAssetUtil(
        `process.stdout.write(JSON.stringify([{ Name: "x".repeat(256) }]));`,
      );
      const refused = await analyzeAppleAssetCatalogs({
        environment: {},
        bundlePath: bundle,
        targetSha256: "a".repeat(64),
        page: { producer_limits: { output_bytes: 64 } },
        analyzeInterfaceBuilder: noInterfaceBuilder,
        assetUtilLauncher: launcher,
        platform: "darwin",
      }).catch((cause: unknown) => cause);
      if (!(refused instanceof AnalysisError))
        throw new Error("Expected the assetutil output refusal");
      expect(projectAnalysisError(refused).details?.limit).toEqual(
        outputLimit(64),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses combined catalog output above the selected budget and admits it once raised",
    async () => {
      const bundle = await createTestTempDirectory("rea-assetutil-combined-");
      for (const name of ["A", "B"]) {
        const resources = join(bundle, name, "Resources");
        await mkdir(resources, { recursive: true });
        await writeFile(join(resources, "Assets.car"), `catalog ${name}`);
      }
      const output = JSON.stringify([{ Name: "Toolbar" }]);
      const launcher = standInAssetUtil(
        `process.stdout.write(${JSON.stringify(output)});`,
      );
      const inspect = (outputBytes: number) =>
        analyzeAppleAssetCatalogs({
          environment: {},
          bundlePath: bundle,
          targetSha256: "a".repeat(64),
          page: { producer_limits: { output_bytes: outputBytes } },
          analyzeInterfaceBuilder: noInterfaceBuilder,
          assetUtilLauncher: launcher,
          platform: "darwin",
        });
      const refused = await inspect(output.length * 2 - 1).catch(
        (cause: unknown) => cause,
      );
      if (!(refused instanceof AnalysisError))
        throw new Error("Expected the combined assetutil output refusal");
      expect(projectAnalysisError(refused).details?.limit).toEqual(
        outputLimit(output.length * 2 - 1),
      );
      await expect(inspect(output.length * 2)).resolves.toMatchObject({
        total_records: 2,
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the 64 MiB assetutil default when producer.output_bytes is unset and clamps an explicit value",
    async () => {
      const bundle = await createTestTempDirectory("rea-assetutil-setting-");
      const resources = join(bundle, "Contents", "Resources");
      await mkdir(resources, { recursive: true });
      await writeFile(join(resources, "Assets.car"), "catalog");
      const large = standInAssetUtil(
        `process.stdout.write(JSON.stringify([{ Name: "x".repeat(${String(5 * 1024 * 1024)}) }]));`,
      );
      const admitted = await analyzeAppleAssetCatalogs({
        environment: {},
        bundlePath: bundle,
        targetSha256: "a".repeat(64),
        analyzeInterfaceBuilder: noInterfaceBuilder,
        assetUtilLauncher: large,
        platform: "darwin",
      });
      expect(admitted.total_records).toBe(1);

      const small = standInAssetUtil(
        `process.stdout.write(JSON.stringify([{ Name: "x".repeat(256) }]));`,
      );
      const refused = await runWithAnalysisOperationSnapshot(
        { revision: 1, overrides: { "producer.output_bytes": 64 } },
        () =>
          analyzeAppleAssetCatalogs({
            environment: {},
            bundlePath: bundle,
            targetSha256: "a".repeat(64),
            analyzeInterfaceBuilder: noInterfaceBuilder,
            assetUtilLauncher: small,
            platform: "darwin",
          }),
      ).catch((cause: unknown) => cause);
      if (!(refused instanceof AnalysisError))
        throw new Error("Expected the session output refusal");
      expect(projectAnalysisError(refused).details?.limit).toMatchObject({
        setting: "producer.output_bytes",
        parameter: "producer_limits.output_bytes",
        effective_value: 64,
        source: "runtime",
        maximum: MAX_ASSETUTIL_OUTPUT_BYTES,
      });

      const aboveCap = MAX_ASSETUTIL_OUTPUT_BYTES + 1;
      const overflowing = standInAssetUtil(
        `process.stdout.write("x".repeat(${String(aboveCap)}));`,
      );
      const clampedRuntime = await runWithAnalysisOperationSnapshot(
        { revision: 1, overrides: { "producer.output_bytes": aboveCap } },
        () =>
          analyzeAppleAssetCatalogs({
            environment: {},
            bundlePath: bundle,
            targetSha256: "a".repeat(64),
            analyzeInterfaceBuilder: noInterfaceBuilder,
            assetUtilLauncher: overflowing,
            platform: "darwin",
          }),
      ).catch((cause: unknown) => cause);
      if (!(clampedRuntime instanceof AnalysisError))
        throw new Error("Expected the above-cap runtime value to be reduced");
      expect(projectAnalysisError(clampedRuntime).details?.limit).toMatchObject(
        {
          setting: "producer.output_bytes",
          effective_value: MAX_ASSETUTIL_OUTPUT_BYTES,
          source: "runtime",
          maximum: MAX_ASSETUTIL_OUTPUT_BYTES,
        },
      );

      const clampedSeed = await analyzeAppleAssetCatalogs({
        environment: { REA_PRODUCER_OUTPUT_BYTES: String(aboveCap) },
        bundlePath: bundle,
        targetSha256: "a".repeat(64),
        analyzeInterfaceBuilder: noInterfaceBuilder,
        assetUtilLauncher: overflowing,
        platform: "darwin",
      }).catch((cause: unknown) => cause);
      if (!(clampedSeed instanceof AnalysisError))
        throw new Error("Expected the above-cap launch seed to be reduced");
      expect(projectAnalysisError(clampedSeed).details?.limit).toMatchObject({
        setting: "producer.output_bytes",
        effective_value: MAX_ASSETUTIL_OUTPUT_BYTES,
        source: "setting",
        maximum: MAX_ASSETUTIL_OUTPUT_BYTES,
      });
    },
  );
});

it("cancels catalog collection while retained cleanup is retried", async () => {
  const bundle = await createTestTempDirectory("rea-asset-catalog-signal-");
  await mkdir(join(bundle, "Contents", "Resources"), { recursive: true });
  await writeFile(
    join(bundle, "Contents", "Resources", "Assets.car"),
    "catalog",
  );
  const resources = new ArtifactResourceScope();
  const gate = phaseGate();
  let releases = 0;
  const owner: ArtifactResourceOwner = {
    kind: "lease",
    resource: join(bundle, "Contents", "Resources", "Assets.car"),
    lease: {
      release: async () => {
        releases += 1;
        if (releases === 1) throw new Error("injected close failure");
        await gate.hold();
      },
    },
  };
  resources.retain(owner);
  const failed = await resources.release(owner);
  expect(failed.kind).toBe("failed");
  const caller = new AbortController();
  const reason = { caller: "cancel while catalog cleanup is retained" };
  const inspection = analyzeAppleAssetCatalogs({
    bundlePath: bundle,
    targetSha256: "a".repeat(64),
    environment: {},
    signal: caller.signal,
    resources,
    analyzeInterfaceBuilder: noInterfaceBuilder,
    platform: "darwin",
  });
  try {
    await gate.reached(inspection, "retained catalog cleanup");
    caller.abort(reason);
    const outcome = await Promise.race([
      inspection.then(
        () => "completed" as const,
        (cause: unknown) => cause,
      ),
      nextTurn("still waiting" as const),
    ]);
    if (outcome === "still waiting")
      throw new Error("Asset catalog inspection waited for retained cleanup");
    expect(outcome).toBeInstanceOf(ArtifactReaderFailure);
    if (!(outcome instanceof ArtifactReaderFailure))
      throw new Error("Expected a cancellation failure");
    expect(outcome).toMatchObject({
      reason: "cancelled",
      cancellation: { reason },
    });
    expect(resources.hasPending).toBe(true);
    expect(releases).toBe(2);
  } finally {
    gate.release();
    await inspection.catch(() => undefined);
    await resources.close();
  }
  expect(resources.hasPending).toBe(false);
});
