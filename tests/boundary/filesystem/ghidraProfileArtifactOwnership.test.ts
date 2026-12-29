import * as extensionModule from "../../../src/ghidra/extensions/GhidraExtensions.js";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { GhidraClient } from "../../../src/ghidra/GhidraClient.js";
import { GhidraHeadlessLauncher } from "../../../src/ghidra/GhidraLauncher.js";
import { GhidraProvider } from "../../../src/ghidra/GhidraProvider.js";
import { ghidraProfileInstallationHost } from "../../../src/ghidra/GhidraInstallation.fixture.js";
import { silentLogger } from "../../../src/logger.js";
import { OwnerCancellation } from "../../../src/domain/analysisErrorCore.js";
import {
  readFile,
  rename,
  truncate,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import {
  resolveGhidraAnalysisSeeds,
  snapshotGhidraAnalysisSeeds,
} from "../../../src/ghidra/GhidraAnalysisSeeds.js";
import {
  resolveGhidraExtensions,
  snapshotGhidraExtensions,
} from "../../../src/ghidra/extensions/GhidraExtensions.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { MAX_GHIDRA_SEED_BYTES } from "../../../src/domain/native/ghidraSeedFile.js";

const controls = vi.hoisted(() => ({
  realpath: undefined as ((path: string) => Promise<void>) | undefined,
  file: undefined as ((handle: FileHandle, path: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { withObservedOpens } =
    await import("../../fixtures/descriptorCloseFailure.js");
  return {
    ...withObservedOpens(actual, {
      opened: (path, handle) => controls.file?.(handle, String(path)),
    }),
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      await controls.realpath?.(String(args[0]));
      return actual.realpath(...args);
    },
  };
});
afterEach(() => {
  controls.file = undefined;
  controls.realpath = undefined;
  vi.restoreAllMocks();
});

const target = {
  path: "/tmp/native",
  kind: "executable",
  format: "elf",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
  sha256: "a".repeat(64),
} as const;
const configured = (
  path: string,
  extra: Readonly<Record<string, string>> = {},
) => {
  const result = parseConfig({ REA_GHIDRA_NATIVEAOT_JAR: path, ...extra });
  if (!result.ok) throw result.error;
  return result.value;
};

const PROFILE_FILES = {
  seed: { name: "seeds.tsv", bytes: Buffer.from("0x1000\tcode\n") },
  extension: {
    name: "extension.jar",
    bytes: Buffer.from([0x50, 0x4b, 3, 4, 0]),
  },
};
type ProfileKind = keyof typeof PROFILE_FILES;

const profileFile = async (
  kind: ProfileKind,
  bytes: Buffer | string = PROFILE_FILES[kind].bytes,
) => {
  const root = await createTestTempDirectory("rea-profile-file-");
  const path = join(root, PROFILE_FILES[kind].name);
  await writeFile(path, bytes);
  const resources = new ArtifactResourceScope();
  const resolveSeeds = (signal?: AbortSignal) =>
    resolveGhidraAnalysisSeeds(path, resources, signal);
  const resolveExtensions = (signal?: AbortSignal) =>
    resolveGhidraExtensions(
      configured(path),
      target,
      "linux",
      resources,
      signal,
    );
  const commit = async () => {
    const seeds = kind === "seed" ? await resolveSeeds() : undefined;
    const extensions =
      kind === "extension" ? await resolveExtensions() : undefined;
    if (seeds?.ok === false || extensions?.ok === false)
      throw new Error("Failed fixture commitment");
    return { seeds: seeds?.value, extensions: extensions?.value ?? [] };
  };
  return {
    root,
    path,
    resources,
    commit,
    resolve: kind === "seed" ? resolveSeeds : resolveExtensions,
  };
};

const refuseClose = (
  selected: (path: string) => boolean,
  reason: string,
  options: {
    readonly onClose?: () => void;
    readonly prepare?: (handle: FileHandle) => void;
  } = {},
) => {
  const state = { closes: 0, allow: false, path: "" };
  controls.file = (handle, opened) => {
    if (!selected(opened)) return;
    controls.file = undefined;
    state.path = opened;
    options.prepare?.(handle);
    const close = handle.close.bind(handle);
    onTestFinished(close);
    vi.spyOn(handle, "close").mockImplementation(async () => {
      state.closes++;
      options.onClose?.();
      if (!state.allow) throw new Error(reason);
      await close();
    });
  };
  return state;
};

it("reports a seed extent over its resource budget without reading the payload", async () => {
  const root = await createTestTempDirectory("rea-profile-capacity-");
  const path = join(root, "seeds.tsv");
  await writeFile(path, "0x1000\tcode\n");
  await truncate(path, MAX_GHIDRA_SEED_BYTES + 1);
  let reads = 0;
  controls.file = (handle, opened) => {
    if (opened !== path) return;
    vi.spyOn(handle, "read").mockImplementation(async () => {
      reads++;
      throw new Error("Oversized input must not be read");
    });
  };
  const resources = new ArtifactResourceScope();
  try {
    expect(await resolveGhidraAnalysisSeeds(path, resources)).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        resource: "file-size",
        retryable: false,
        reportedLimits: {
          maximum_bytes: MAX_GHIDRA_SEED_BYTES,
          observed_bytes: String(MAX_GHIDRA_SEED_BYTES + 1),
        },
      },
    });
    expect(reads).toBe(0);
  } finally {
    await resources.close();
  }
});

it.each(
  (["seed", "extension"] as const).flatMap((kind) =>
    [false, true].map((lateAbort) => ({ kind, lateAbort })),
  ),
)(
  "retains $kind read failure and exact close owner through retry (late abort: $lateAbort)",
  async ({ kind, lateAbort }) => {
    const { path, resources, resolve } = await profileFile(kind);
    const controller = new AbortController();
    const physical = new Error("controlled profile read failure");
    const held = refuseClose(
      (opened) => opened === path,
      "controlled profile close failure",
      {
        prepare: (handle) =>
          vi.spyOn(handle, "read").mockRejectedValue(physical),
        onClose: () => {
          if (lateAbort)
            controller.abort({ caller: "after physical profile failure" });
        },
      },
    );
    try {
      const result = await resolve(controller.signal);
      if (result.ok) throw new Error("Expected profile read failure");
      expect(
        result.error.message + JSON.stringify(result.error.diagnostics),
      ).toContain(physical.message);
      expect(result.error._tag).toBe("ProviderAdapterError");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toEqual([path]);
      expect(resources.hasPending).toBe(true);
      await expect(resources.retryCleanup()).rejects.toMatchObject({
        cleanup: {
          reason: "controlled profile close failure",
          resources: [path],
        },
      });
      expect(held.closes).toBe(2);
      let extraOpens = 0;
      controls.file = () => {
        extraOpens++;
      };
      const refused = await resolve();
      if (refused.ok) throw new Error("Unexpected admission");
      expect(refused.error.cleanupIncomplete).toBe(true);
      expect(extraOpens).toBe(0);
      expect(held.closes).toBe(3);
      held.allow = true;
      await resources.retryCleanup();
      expect(held.closes).toBe(4);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(refused.error.cleanupIncomplete).toBe(false);
      expect(resources.hasPending).toBe(false);
    } finally {
      held.allow = true;
      await resources.close();
    }
  },
);

it.each(["grow", "replace"])(
  "refuses seeds that %s during the admitted read",
  async (mode) => {
    const root = await createTestTempDirectory("rea-seed-growth-");
    const path = join(root, "seeds.tsv");
    await writeFile(path, "0x1000\tcode\n");
    const resources = new ArtifactResourceScope();
    controls.file = (handle, opened) => {
      if (opened !== path) return;
      controls.file = undefined;
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(
        async (...args: Parameters<typeof handle.read>) => {
          const result = await read(...args);
          if (mode === "grow")
            await writeFile(path, "0x1000\tcode\n0x2000\tcode\n");
          else {
            const next = join(root, "replacement.tsv");
            await writeFile(next, "0x1000\tcode\n");
            await rename(next, path);
          }
          return result;
        },
      );
    };
    try {
      expect((await resolveGhidraAnalysisSeeds(path, resources)).ok).toBe(
        false,
      );
    } finally {
      await resources.close();
    }
  },
);

it.each(["seed", "extension"] as const)(
  "retains %s cleanup and exact cancellation during final close",
  async (kind) => {
    const { path, resources, resolve } = await profileFile(kind);
    const controller = new AbortController();
    const reason = { caller: "final profile close" };
    const held = refuseClose(
      (opened) => opened === path,
      "controlled final profile close failure",
      { onClose: () => controller.abort(reason) },
    );
    try {
      const result = await resolve(controller.signal);
      if (result.ok) throw new Error("Expected cancelled finalization");
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
        cleanupIncomplete: true,
        cleanupResources: [path],
      });
      held.allow = true;
      await resources.retryCleanup();
      expect(result.error.cleanupIncomplete).toBe(false);
    } finally {
      held.allow = true;
      await resources.close();
    }
  },
);

it.each([
  ["seed", "seeds/seeds.tsv"],
  ["extension", "extensions/nativeaot.jar"],
] as const)(
  "retains %s snapshot output owner after cancellation during close",
  async (kind, snapshot) => {
    const { root, resources, commit } = await profileFile(kind);
    const { seeds, extensions } = await commit();
    const output = join(root, snapshot);
    const controller = new AbortController();
    const reason = { caller: "snapshot output close" };
    const held = refuseClose(
      (opened) => opened === output,
      "controlled snapshot output close failure",
      { onClose: () => controller.abort(reason) },
    );
    try {
      const writing =
        seeds === undefined
          ? snapshotGhidraExtensions(
              extensions,
              root,
              resources,
              controller.signal,
            )
          : snapshotGhidraAnalysisSeeds(
              seeds,
              root,
              resources,
              controller.signal,
            );
      const error: unknown = await writing.then(
        () => {
          throw new Error("Expected snapshot failure");
        },
        (cause: unknown) => cause,
      );
      expect(error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
        cleanupIncomplete: true,
        cleanupResources: [output],
      });
      expect(
        Buffer.compare(await readFile(output), PROFILE_FILES[kind].bytes),
      ).toBe(0);
      held.allow = true;
      await resources.retryCleanup();
      expect(error).toMatchObject({ cleanupIncomplete: false });
    } finally {
      held.allow = true;
      await resources.close();
    }
  },
);

it("joins whole provider resolution before shutdown and gates the next admission", async () => {
  const root = await createTestTempDirectory("rea-profile-completion-");
  const jar = join(root, "extension.jar");
  const seed = join(root, "seeds.tsv");
  await writeFile(jar, Buffer.from([0x50, 0x4b, 3, 4, 0]));
  await writeFile(seed, "0x1000\tcode\n");
  const provider = new GhidraProvider(
    configured(jar, {
      GHIDRA_INSTALL_DIR: "/ghidra",
      REA_GHIDRA_SEED_FILE: seed,
    }),
    silentLogger,
    {},
    ghidraProfileInstallationHost,
  );
  const profileResolution = phaseGate();
  controls.realpath = async (path) => {
    if (path !== seed) return;
    controls.realpath = undefined;
    await profileResolution.hold();
  };
  let opens = 0;
  controls.file = () => {
    opens++;
  };
  const resolving = provider.resolveAnalysisProfile(target);
  let closing: ReturnType<typeof provider.closeOwnedResources> | undefined;
  let next: ReturnType<typeof provider.resolveAnalysisProfile> | undefined;
  try {
    await profileResolution.reached(resolving, "profile resolution");
    const count = opens;
    let closed = false;
    closing = provider.closeOwnedResources().then((result) => {
      closed = true;
      return result;
    });
    next = provider.resolveAnalysisProfile(target);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(opens).toBe(count);
    expect(provider.hasPendingOwnedResources()).toBe(true);
    profileResolution.release();
    const stopped = await resolving;
    if (stopped.ok) throw new Error("Expected owned resolution cancellation");
    expect(stopped.error.cause).toBe(OwnerCancellation.startupOwnerClosed);
    expect(stopped).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "open_binary",
        cause: OwnerCancellation.startupOwnerClosed,
      },
    });
    expect(await closing).toEqual({ ok: true, value: null });
    expect((await next).ok).toBe(true);
    expect(provider.hasPendingOwnedResources()).toBe(false);
  } finally {
    profileResolution.release();
    await Promise.allSettled([
      resolving,
      ...(closing ? [closing] : []),
      ...(next ? [next] : []),
    ]);
    await provider.closeOwnedResources();
  }
});

it.each([
  ["seed", "seeds.tsv"],
  ["extension", "nativeaot.jar"],
] as const)(
  "preserves %s snapshot write failure through client cancellation and cleanup retry",
  async (kind, snapshot) => {
    const { root, path, resources, commit } = await profileFile(kind);
    const { seeds, extensions } = await commit();
    const targetPath = join(root, "target.bin");
    await writeFile(targetPath, "synthetic target");
    const spawn = vi.fn();
    const client = new GhidraClient({
      launcher: new GhidraHeadlessLauncher({
        environment: {},
        analyzeHeadlessPath: join(root, "support/analyzeHeadless"),
        configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
        bridgeScriptPath: "/packaged/ReaGhidraBridge.java",
        ...(seeds === undefined ? {} : { analysisSeeds: seeds }),
        analysisExtensions: extensions,
        spawnProcess: spawn,
      }),
      targetPath,
      targetSha256: createHash("sha256")
        .update("synthetic target")
        .digest("hex"),
      providerVersion: "12.1.4",
      profileDigest: "b".repeat(64),
    });
    const controller = new AbortController();
    const physical = new Error("controlled snapshot physical write failure");
    const held = refuseClose(
      (opened) => opened !== path && basename(opened) === snapshot,
      "controlled snapshot close failure",
      {
        prepare: (handle) =>
          vi.spyOn(handle, "writeFile").mockRejectedValue(physical),
        onClose: () =>
          controller.abort({ caller: "after snapshot write failure" }),
      },
    );
    try {
      const result = await client.start(controller.signal);
      if (result.ok) throw new Error("Failed snapshot admitted");
      expect(result.error.kind).toBe("start");
      expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupFailure?.cleanupResources).toContain(
        held.path,
      );
      expect(result.error.cause).toMatchObject({
        primaryFailure: { diagnostics: { reason: physical.message } },
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(held.closes).toBe(2);
      held.allow = true;
      await client.close();
      expect(held.closes).toBe(3);
      expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(false);
    } finally {
      held.allow = true;
      await client.close();
      await resources.close();
    }
  },
);

it("preserves the exact cancellation reason between extension completion and provider continuation", async () => {
  const root = await createTestTempDirectory("rea-profile-handoff-");
  const jar = join(root, "extension.jar");
  await writeFile(jar, Buffer.from([0x50, 0x4b, 3, 4, 0]));
  const controller = new AbortController();
  const reason = { caller: "profile continuation" };
  const resolve = extensionModule.resolveGhidraExtensions;
  vi.spyOn(extensionModule, "resolveGhidraExtensions").mockImplementationOnce(
    async (...args) => {
      const result = await resolve(...args);
      queueMicrotask(() => controller.abort(reason));
      return result;
    },
  );
  const provider = new GhidraProvider(
    configured(jar, { GHIDRA_INSTALL_DIR: "/ghidra" }),
    silentLogger,
    {},
    ghidraProfileInstallationHost,
  );
  try {
    const result = await provider.resolveAnalysisProfile(target, {
      signal: controller.signal,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    if (result.ok) throw new Error("Cancelled handoff admitted");
    expect(result.error.cause).toBe(reason);
  } finally {
    await provider.closeOwnedResources();
  }
});

it.each([
  {
    kind: "seed",
    bytes: "0x1000\tinvalid\n",
    facts: {
      primary_error: {
        code: "configuration_invalid",
        details: {
          settings: [
            {
              setting: "REA_GHIDRA_SEED_FILE",
              constraint: expect.stringContaining("kind must be"),
            },
          ],
        },
      },
    },
  },
  {
    kind: "extension",
    bytes: "invalid jar",
    facts: { code: "not_jar", reason: "not_jar" },
  },
] as const)(
  "preserves malformed $kind facts before final close failure and late cancellation",
  async ({ kind, bytes, facts }) => {
    const { path, resources, resolve } = await profileFile(kind, bytes);
    const controller = new AbortController();
    const held = refuseClose(
      (opened) => opened === path,
      "controlled malformed artifact close failure",
      {
        onClose: () =>
          controller.abort({ caller: "after format interpretation" }),
      },
    );
    try {
      const result = await resolve(controller.signal);
      if (result.ok) throw new Error("Malformed artifact admitted");
      expect(result.error._tag).toBe("ProviderAdapterError");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toEqual([path]);
      expect(result.error.diagnostics).toMatchObject(facts);
      if (kind === "extension")
        expect(result.error.diagnostics).toMatchObject({ path });
      held.allow = true;
      await resources.retryCleanup();
      expect(result.error.cleanupIncomplete).toBe(false);
    } finally {
      held.allow = true;
      await resources.close();
    }
  },
);
