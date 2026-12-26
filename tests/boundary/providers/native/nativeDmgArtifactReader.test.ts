import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";

import { build } from "plist";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { execFileOutput } from "../../../../src/process/ExecFileOutput.js";
import { OwnedCommandFailure } from "../../../../src/process/OwnedCommand.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOmission,
} from "../../../../src/resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../../../src/resources/ArtifactResourceScope.js";
import { OwnedFileHandle } from "../../../../src/filesystem/OwnedFileHandle.js";
import {
  NativeDmgArtifactReader,
  type NativeDmgHost,
} from "../../../../src/artifacts/NativeDmgArtifactReader.js";
import { scanCanonicalArtifactInventoryInScope } from "../../../../src/artifacts/inventory/scanCanonical.js";
import {
  DirectoryArtifactReader,
  translateArtifactFailure,
} from "../../../../src/resources/index.js";

const IMAGE = "/tmp/image.dmg";

const createAttachedReader = async (
  host?: NativeDmgHost,
  { path = IMAGE, signal }: { path?: string; signal?: AbortSignal } = {},
): Promise<NativeDmgArtifactReader> => {
  const reader = new NativeDmgArtifactReader(path, process.env, host);
  try {
    for await (const _entry of reader.entries(signal)) {
      // Force lazy initialization while keeping the existing lifecycle tests concise.
    }
    return reader;
  } catch (cause: unknown) {
    try {
      await reader.close();
    } catch (cleanupCause: unknown) {
      throw ArtifactReaderFailure.withCleanup(
        cause,
        ArtifactReaderFailure.cleanupObservation(
          cleanupCause,
          `DMG mount root ${path}`,
        ),
      );
    }
    throw cause;
  }
};

const entryPaths = async (
  reader: NativeDmgArtifactReader,
  signal?: AbortSignal,
): Promise<string[]> => {
  const paths: string[] = [];
  for await (const entry of reader.entries(signal)) paths.push(entry.path);
  return paths;
};

const infoPlist = (
  imagePath: string,
  entities: { "dev-entry": string; "mount-point"?: string }[],
): string =>
  build({
    images: [{ "image-path": imagePath, "system-entities": entities }],
  });

const emptyInfoPlist = build({ images: [] });

const attachPlist = (
  entities: { "dev-entry": string; "mount-point"?: string }[],
): string => build({ "system-entities": entities });

const createMountFixture = () => {
  let root: string | undefined;
  onTestFinished(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  });
  const rememberRoot = (arguments_: readonly string[]): string => {
    root = arguments_[arguments_.indexOf("-mountroot") + 1];
    if (root === undefined) throw new Error("missing mount root");
    return root;
  };
  return {
    root: () => root,
    rememberRoot,
    async createVolume(
      arguments_: readonly string[],
      contents?: string,
    ): Promise<{ readonly mountRoot: string; readonly mountPoint: string }> {
      const mountRoot = rememberRoot(arguments_);
      const mountPoint = join(mountRoot, "Fixture");
      await mkdir(mountPoint);
      if (contents !== undefined)
        await writeFile(join(mountPoint, "hello.txt"), contents);
      return { mountRoot, mountPoint };
    },
  };
};

type DmgEntity = { "dev-entry": string; "mount-point"?: string };
type DmgCommand = "verify" | "info" | "attach" | "detach";
type DmgAnswer = Awaited<ReturnType<NativeDmgHost["run"]>>;
interface MountState {
  calls: string[][];
  attached: boolean;
  mountRoot: string;
  mountPoint: string;
}
const succeeded = (stdout = ""): DmgAnswer => ({ stdout, exitCode: 0 });

const mountedImageHost = ({
  entities = (mountPoint: string): DmgEntity[] => [
    { "dev-entry": "/dev/disk24", "mount-point": mountPoint },
  ],
  path = IMAGE,
  contents,
  on = {},
}: {
  entities?: (mountPoint: string) => DmgEntity[];
  path?: string;
  contents?: string;
  on?: Partial<
    Record<
      DmgCommand,
      (
        arguments_: readonly string[],
        signal?: AbortSignal,
      ) => DmgAnswer | undefined | Promise<DmgAnswer | undefined>
    >
  >;
} = {}) => {
  const mount = createMountFixture();
  const state: MountState = {
    calls: [],
    attached: false,
    mountRoot: "",
    mountPoint: "",
  };
  const mountImage = async (arguments_: readonly string[]) => {
    Object.assign(state, await mount.createVolume(arguments_, contents));
    state.attached = true;
  };
  const host: NativeDmgHost = {
    delay: () => Promise.resolve(),
    async run(arguments_, signal) {
      state.calls.push([...arguments_]);
      const command = arguments_[0] as DmgCommand;
      const answer = await on[command]?.(arguments_, signal);
      if (answer !== undefined) return answer;
      if (command === "attach") {
        await mountImage(arguments_);
        return succeeded(attachPlist(entities(state.mountPoint)));
      }
      if (command === "info")
        return succeeded(
          state.attached
            ? infoPlist(path, entities(state.mountPoint))
            : emptyInfoPlist,
        );
      if (command === "detach") state.attached = false;
      return succeeded();
    },
  };
  return {
    host,
    state,
    mount,
    mountImage,
    operations: () => state.calls.map(([operation]) => operation),
    detached: () => state.calls.filter(([operation]) => operation === "detach"),
  };
};

const createOmittedInventoryHost = () => {
  const image = mountedImageHost({
    contents: "owned mount",
    on: {
      info: () =>
        state.inventoryMode === "omitted"
          ? succeeded(emptyInfoPlist)
          : undefined,
      detach: () => {
        state.detachAttempts += 1;
        return state.detachAttempts < 5
          ? { stdout: "", stderr: "device busy", exitCode: 1 }
          : undefined;
      },
    },
  });
  const state: MountState & {
    inventoryMode: "omitted" | "listed";
    detachAttempts: number;
  } = Object.assign(image.state, {
    inventoryMode: "omitted" as const,
    detachAttempts: 0,
  });
  return { host: image.host, state };
};

describe("DMG inventory reader ownership", () => {
  it("lets inventory clean up a lazy reader after attach fails", async () => {
    const parent = await createTestTempDirectory("rea-dmg-inventory-owner-");
    const path = join(parent, "image.dmg");
    const image = Buffer.alloc(512);
    image.write("koly", 0, "ascii");
    await writeFile(path, image);

    let infoAvailable = false;
    const mounted = mountedImageHost({
      path,
      contents: "owned",
      entities: (mountPoint) => [
        {
          "dev-entry": "/dev/disk-inventory-owner",
          "mount-point": mountPoint,
        },
      ],
      on: {
        info: () =>
          mounted.state.attached && !infoAvailable
            ? {
                stdout: "",
                stderr: "temporary hdiutil info failure",
                exitCode: 1,
              }
            : undefined,
        attach: async (arguments_) => {
          await mounted.mountImage(arguments_);
          return succeeded("malformed attach plist");
        },
      },
    });

    let reader: NativeDmgArtifactReader | undefined;
    let closeCalls = 0;
    const resourceScope = new ArtifactResourceScope();
    onTestFinished(() => resourceScope.close());
    const failure = await resourceScope
      .run(() =>
        scanCanonicalArtifactInventoryInScope(
          path,
          { resourceScope },
          (inputPath, _format, environment) => {
            reader = new NativeDmgArtifactReader(
              inputPath,
              environment,
              mounted.host,
            );
            const closeReader = reader.close.bind(reader);
            reader.close = () => {
              closeCalls += 1;
              return closeReader();
            };
            return reader;
          },
        ),
      )
      .catch((cause: unknown) => cause);

    expect(failure).toMatchObject({
      reason: "io",
      cleanup: {
        resources: expect.arrayContaining([
          expect.stringMatching(/^DMG attachment ownership unknown/u),
          expect.stringMatching(/^DMG mount root /u),
        ]),
      },
    });
    if (reader === undefined)
      throw new Error("Inventory did not construct its DMG reader");
    expect(closeCalls).toBe(1);
    const { mountRoot } = mounted.state;
    expect(await realpath(mountRoot)).toBe(mountRoot);

    infoAvailable = true;
    await resourceScope.close();
    expect(closeCalls).toBe(2);
    expect(mounted.state.attached).toBe(false);
    await expect(realpath(mountRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(mounted.operations()).toEqual([
      "verify",
      "info",
      "attach",
      "info",
      "info",
      "detach",
    ]);
  });
});

describe("native DMG lazy initialization", () => {
  it("does not attach before entries and stays closed when closed first", async () => {
    const calls: string[][] = [];
    const reader = new NativeDmgArtifactReader("/tmp/image.dmg", process.env, {
      run: (arguments_) => {
        calls.push([...arguments_]);
        return Promise.resolve({ stdout: "", exitCode: 0 });
      },
    });

    await reader.close();
    await expect(entryPaths(reader)).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(calls).toEqual([]);
  });

  it("shares one lazy attach across concurrent entries calls", async () => {
    const { host, state } = createOmittedInventoryHost();
    const reader = new NativeDmgArtifactReader(
      "/tmp/image.dmg",
      process.env,
      host,
    );
    try {
      const [first, second] = await Promise.all([
        entryPaths(reader),
        entryPaths(reader),
      ]);
      expect(first).toEqual([
        "image.dmg/Fixture",
        "image.dmg/Fixture/hello.txt",
      ]);
      expect(second).toEqual(first);
      expect(
        state.calls.filter(([operation]) => operation === "attach"),
      ).toHaveLength(1);
    } finally {
      state.detachAttempts = 4;
      await reader.close();
    }
  });

  it("waits for a shared attach before close and rejects its pending entries", async () => {
    let markAttachStarted = (): void => {};
    const attachStarted = new Promise<void>((resolve) => {
      markAttachStarted = resolve;
    });
    let finishAttach = (): void => {};
    const attachFinished = new Promise<void>((resolve) => {
      finishAttach = resolve;
    });
    const image = mountedImageHost({
      contents: "owned",
      on: {
        attach: async (arguments_) => {
          await image.mountImage(arguments_);
          markAttachStarted();
          await attachFinished;
          return succeeded(
            attachPlist([
              {
                "dev-entry": "/dev/disk24",
                "mount-point": image.state.mountPoint,
              },
            ]),
          );
        },
      },
    });
    const reader = new NativeDmgArtifactReader(IMAGE, process.env, image.host);

    const entries = entryPaths(reader);
    await attachStarted;
    let closeFinished = false;
    const closing = reader.close().then(() => {
      closeFinished = true;
    });
    await Promise.resolve();
    expect(closeFinished).toBe(false);

    finishAttach();

    await expect(entries).rejects.toMatchObject({ reason: "unavailable" });
    await closing;
    expect(
      image.operations().filter((operation) => operation === "attach"),
    ).toHaveLength(1);
    expect(image.detached()).toEqual([["detach", "/dev/disk24"]]);
    expect(
      await realpath(image.state.mountRoot).catch(() => undefined),
    ).toBeUndefined();
  });
});

describe("native DMG directory ownership", () => {
  it("closes unread member streams and suspended traversal handles before detach", async () => {
    let unread: Readable | undefined;
    let unreadHandleRejectedAtDetach = false;
    const image = mountedImageHost({
      contents: "unread bytes",
      on: {
        detach: async () => {
          await unread?.[Symbol.asyncIterator]()
            .next()
            .catch(() => {
              unreadHandleRejectedAtDetach = true;
            });
          return undefined;
        },
      },
    });
    const reader = await createAttachedReader(image.host);
    let fileEntry: ArtifactEntry | undefined;
    for await (const entry of reader.entries())
      if (entry.path.endsWith("/hello.txt")) fileEntry = entry;
    if (fileEntry === undefined) throw new Error("expected hello.txt");
    unread = await reader.open(fileEntry);
    const iterator = reader.entries()[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done) throw new Error("expected a mounted directory entry");
    await reader.close();
    expect(image.detached()).toEqual([["detach", "/dev/disk24"]]);
    expect(unreadHandleRejectedAtDetach).toBe(true);
    await expect(realpath(image.state.mountRoot)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(iterator.next()).rejects.toMatchObject({
      reason: "unavailable",
      message: "DMG reader is closed",
    });
  });
});

describe("native DMG traversal shutdown", () => {
  it("waits for a pending directory advance before detaching", async () => {
    const { host, state } = createOmittedInventoryHost();
    state.inventoryMode = "listed";
    state.detachAttempts = 4;
    const originalEntries = DirectoryArtifactReader.prototype.entries;
    let gateAdvance = false;
    let markAdvanceStarted = (): void => {};
    const advanceStarted = new Promise<void>((resolve) => {
      markAdvanceStarted = resolve;
    });
    let releaseAdvance = (): void => {};
    const advanceGate = new Promise<void>((resolve) => {
      releaseAdvance = resolve;
    });
    const entriesSpy = vi
      .spyOn(DirectoryArtifactReader.prototype, "entries")
      .mockImplementation(async function* (
        this: DirectoryArtifactReader,
        signal?: AbortSignal,
        selection?: Parameters<DirectoryArtifactReader["entries"]>[1],
      ) {
        const iterator = originalEntries
          .call(this, signal, selection)
          [Symbol.asyncIterator]();
        try {
          for (;;) {
            const next = await iterator.next();
            if (next.done) return;
            if (gateAdvance) {
              markAdvanceStarted();
              await advanceGate;
            }
            yield next.value;
          }
        } finally {
          await iterator.return?.();
        }
      });
    try {
      const reader = await createAttachedReader(host);
      gateAdvance = true;
      const iterator = reader.entries()[Symbol.asyncIterator]();
      const advancing = iterator.next();
      await advanceStarted;
      const closing = reader.close();
      await Promise.resolve();
      expect(state.detachAttempts).toBe(4);
      releaseAdvance();
      await expect(advancing).rejects.toMatchObject({
        reason: "unavailable",
        message: "DMG reader is closed",
      });
      await closing;
      expect(state.detachAttempts).toBe(5);
      await expect(realpath(state.mountRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      entriesSpy.mockRestore();
    }
  });
});

describe("native DMG directory close recovery", () => {
  it("retains a mounted directory after its close fails and retries before detach", async () => {
    const { host, state } = createOmittedInventoryHost();
    state.inventoryMode = "listed";
    state.detachAttempts = 4;
    const closeDirectory = vi
      .spyOn(DirectoryArtifactReader.prototype, "close")
      .mockImplementationOnce(async () => {
        throw new Error("injected directory close failure");
      });
    try {
      const reader = await createAttachedReader(host);
      const failure = await reader.close().catch((cause: unknown) => cause);
      expect(failure).toMatchObject({
        reason: "io",
        cleanup: {
          resources: expect.arrayContaining([
            expect.stringMatching(/^DMG mounted directory at /u),
            expect.stringMatching(/^DMG mount root /u),
          ]),
        },
      });
      expect(state.detachAttempts).toBe(4);
      expect(await realpath(state.mountRoot)).toBe(state.mountRoot);

      await reader.close();
      expect(closeDirectory).toHaveBeenCalledTimes(2);
      expect(state.detachAttempts).toBe(5);
      await expect(realpath(state.mountRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      closeDirectory.mockRestore();
    }
  });
});

describe("native DMG artifact reader", () => {
  it("uses plist attachment metadata and detaches returned devices", async () => {
    const image = mountedImageHost({ contents: "hello" });
    const reader = await createAttachedReader(image.host);
    const { calls, mountPoint } = image.state;
    if (process.platform !== "win32")
      await execFileOutput("mkfifo", [join(mountPoint, "special.pipe")]);
    const entries = [];
    const omissions: ArtifactTraversalOmission[] = [];
    for await (const entry of reader.entries(undefined, {
      onOmission: (omission) => omissions.push(omission),
    }))
      entries.push(entry.path);
    expect(entries).toContain("image.dmg/Fixture/hello.txt");
    if (process.platform !== "win32")
      expect(omissions).toEqual([
        { path: "image.dmg/Fixture/special.pipe", kind: "fifo" },
      ]);
    const provenance = reader.provenance();
    const first = provenance[0];
    if (first === undefined) throw new Error("expected attachment provenance");
    Reflect.set(first, "tool", "forged");
    expect(reader.provenance()[0]?.tool).toBe("/usr/bin/hdiutil");
    await reader.close();
    expect(calls).toContainEqual(["verify", "/tmp/image.dmg"]);
    expect(calls).toContainEqual(["detach", "/dev/disk24"]);
  });

  it("retains the root and reports unknown ownership when recovery discovery fails", async () => {
    const image = mountedImageHost({
      on: {
        info: () =>
          image.mount.root() === undefined
            ? undefined
            : {
                stdout: "unavailable info plist",
                stderr: "hdiutil info failed",
                exitCode: 1,
              },
        attach: (arguments_) => {
          image.mount.rememberRoot(arguments_);
          return succeeded(build({ unexpected: true }));
        },
      },
    });
    const { host, mount } = image;
    await expect(createAttachedReader(host)).rejects.toMatchObject({
      reason: "io",
      cleanup: {
        resources: expect.arrayContaining([
          expect.stringMatching(
            /^DMG attachment ownership unknown at mount root /u,
          ),
          expect.stringMatching(/^DMG mount root /u),
        ]),
      },
    });
    expect(mount.root()).toBeDefined();
    expect(await realpath(mount.root() ?? "")).toBe(mount.root());
  });
});

describe("DMG attach recovery", () => {
  it("keeps attach-output ownership when the first inventory omits the mount", async () => {
    const { host, state } = createOmittedInventoryHost();
    const reader = await createAttachedReader(host);
    await expect(reader.close()).rejects.toMatchObject({
      reason: "unavailable",
      cleanup: {
        resources: expect.arrayContaining([
          "DMG device /dev/disk24",
          expect.stringMatching(/^DMG mount root /u),
        ]),
      },
    });
    expect(state.detachAttempts).toBe(4);
    expect(await realpath(state.mountRoot)).toBe(state.mountRoot);

    state.inventoryMode = "listed";
    await reader.close();
    expect(state.detachAttempts).toBe(5);
    expect(
      await realpath(state.mountRoot).catch(() => undefined),
    ).toBeUndefined();
  });
});

describe("DMG rooted ownership isolation", () => {
  it("detaches its rooted group while leaving a concurrent foreign image alone", async () => {
    const image = mountedImageHost({
      on: {
        info: () =>
          image.state.attached
            ? succeeded(
                build({
                  images: [
                    {
                      "image-path": IMAGE,
                      "system-entities": [
                        {
                          "dev-entry": "/dev/disk24",
                          "mount-point": image.state.mountPoint,
                        },
                      ],
                    },
                    {
                      "image-path": "/tmp/foreign.dmg",
                      "system-entities": [
                        {
                          "dev-entry": "/dev/disk99",
                          "mount-point": "/Volumes/Foreign",
                        },
                      ],
                    },
                  ],
                }),
              )
            : undefined,
      },
    });

    const reader = await createAttachedReader(image.host);
    await reader.close();
    expect(image.detached()).toEqual([["detach", "/dev/disk24"]]);
    expect(image.state.attached).toBe(false);
    expect(
      await realpath(image.state.mountRoot).catch(() => undefined),
    ).toBeUndefined();
  });
});

describe("DMG failed attach output recovery", () => {
  it("uses captured attach stdout to recover a failed command's rooted device", async () => {
    const calls: string[][] = [];
    const mount = createMountFixture();
    const host: NativeDmgHost = {
      run(arguments_) {
        calls.push([...arguments_]);
        if (arguments_[0] === "info")
          return Promise.resolve({
            stdout: emptyInfoPlist,
            exitCode: 0,
          });
        if (arguments_[0] === "attach") {
          const mountRoot = mount.rememberRoot(arguments_);
          return Promise.resolve({
            stdout: attachPlist([
              {
                "dev-entry": "/dev/disk25",
                "mount-point": join(mountRoot, "Fixture"),
              },
            ]),
            stderr: "attach interrupted after mounting",
            exitCode: 1,
          });
        }
        return Promise.resolve({ stdout: "", exitCode: 0 });
      },
    };

    await expect(createAttachedReader(host)).rejects.toThrow(
      /hdiutil attach failed/u,
    );
    expect(calls).toContainEqual(["detach", "/dev/disk25"]);
    expect(
      await realpath(mount.root() ?? "").catch(() => undefined),
    ).toBeUndefined();
  });
});

describe("DMG attach fallback recovery", () => {
  it("recovers a mounted image after the attach plist is malformed", async () => {
    const image = mountedImageHost({
      contents: "recovered mount",
      entities: (mountPoint) => [
        { "dev-entry": "/dev/disk20" },
        { "dev-entry": "/dev/disk20s1", "mount-point": mountPoint },
      ],
      on: {
        attach: async (arguments_) => {
          await image.mountImage(arguments_);
          return succeeded("{invalid plist");
        },
      },
    });

    await expect(createAttachedReader(image.host)).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "io",
      message: "hdiutil returned a malformed attachment plist",
    });
    expect(image.operations()).toEqual([
      "verify",
      "info",
      "attach",
      "info",
      "detach",
    ]);
    expect(image.detached()).toEqual([["detach", "/dev/disk20"]]);
    expect(
      await realpath(image.state.mountRoot).catch(() => undefined),
    ).toBeUndefined();
  });

  it("keeps unmounted new devices ambiguous without detaching them", async () => {
    const calls: string[][] = [];
    const mount = createMountFixture();
    const host: NativeDmgHost = {
      run(arguments_) {
        calls.push([...arguments_]);
        if (arguments_[0] === "info")
          return Promise.resolve({
            stdout:
              mount.root() === undefined
                ? emptyInfoPlist
                : infoPlist("/tmp/image.dmg", [{ "dev-entry": "/dev/disk23" }]),
            exitCode: 0,
          });
        if (arguments_[0] !== "attach")
          return Promise.resolve({ stdout: "", exitCode: 0 });
        mount.rememberRoot(arguments_);
        return Promise.resolve({
          stdout: attachPlist([{ "dev-entry": "/dev/disk23" }]),
          exitCode: 0,
        });
      },
    };

    await expect(createAttachedReader(host)).rejects.toMatchObject({
      reason: "unavailable",
      cleanup: {
        resources: expect.arrayContaining([
          expect.stringMatching(
            /^DMG attachment ownership unknown at mount root /u,
          ),
          expect.stringMatching(/^DMG mount root /u),
        ]),
      },
    });
    expect(calls.filter(([operation]) => operation === "detach")).toEqual([]);
    expect(await realpath(mount.root() ?? "")).toBe(mount.root());
  });
});

describe("DMG attach cancellation and preexisting mounts", () => {
  it.each(["owned cancellation", "opaque AbortError"] as const)(
    "waits for an aborted attach result before discovering and detaching its mount (%s)",
    async (kind) => {
      const controller = new AbortController();
      const reason = { request: "cancel DMG attach" };
      const commandFailure =
        kind === "owned cancellation"
          ? new OwnedCommandFailure(
              "cancelled",
              "Command cancelled.",
              null,
              null,
              {
                cancellation: { reason },
              },
            )
          : Object.assign(new Error("attach aborted"), { name: "AbortError" });
      let markAttachStarted = (): void => {};
      const attachStarted = new Promise<void>((resolveStarted) => {
        markAttachStarted = resolveStarted;
      });
      const image = mountedImageHost({
        contents: "after exit",
        on: {
          attach: (arguments_, signal) => {
            image.mount.rememberRoot(arguments_);
            markAttachStarted();
            return new Promise((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () =>
                  void image
                    .mountImage(arguments_)
                    .then(() => reject(commandFailure)),
                { once: true },
              );
            });
          },
        },
      });

      const creating = createAttachedReader(image.host, {
        signal: controller.signal,
      });
      await attachStarted;
      controller.abort(reason);
      const failure: unknown = await creating.catch((cause: unknown) => cause);
      if (!(failure instanceof ArtifactReaderFailure))
        throw new Error("Expected the settled attach failure");
      expect(failure.reason).toBe(
        kind === "owned cancellation" ? "cancelled" : "unavailable",
      );
      expect(failure.cause).toBe(commandFailure);
      if (kind === "owned cancellation")
        expect(failure.cancellation?.reason).toBe(reason);
      else expect(failure.cancellation).toBeUndefined();
      expect(image.operations()).toEqual([
        "verify",
        "info",
        "attach",
        "info",
        "detach",
      ]);
      expect(image.detached()).toEqual([["detach", "/dev/disk24"]]);
      expect(image.state.attached).toBe(false);
      await expect(realpath(image.state.mountRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("leaves a preexisting outside-root mount attached", async () => {
    const calls: string[][] = [];
    const host: NativeDmgHost = {
      async run(arguments_) {
        calls.push([...arguments_]);
        if (arguments_[0] === "info")
          return {
            stdout: infoPlist("/tmp/image.dmg", [
              {
                "dev-entry": "/dev/disk22",
                "mount-point": "/Volumes/AlreadyMounted",
              },
            ]),
            exitCode: 0,
          };
        if (arguments_[0] === "attach")
          return {
            stdout: attachPlist([
              {
                "dev-entry": "/dev/disk22",
                "mount-point": "/Volumes/AlreadyMounted",
              },
            ]),
            exitCode: 0,
          };
        return { stdout: "", exitCode: 0 };
      },
    };

    await expect(createAttachedReader(host)).rejects.toMatchObject({
      reason: "path",
    });
    expect(calls.filter(([operation]) => operation === "detach")).toEqual([]);
    expect(calls.map(([operation]) => operation)).toEqual([
      "verify",
      "info",
      "attach",
      "info",
    ]);
  });
});

describe("native DMG command failure diagnostics", () => {
  it("removes an empty root when the attach process never started", async () => {
    const calls: string[][] = [];
    let mountRoot: string | undefined;
    onTestFinished(async () => {
      if (mountRoot !== undefined)
        await rm(mountRoot, { recursive: true, force: true });
    });
    const host: NativeDmgHost = {
      run(arguments_) {
        calls.push([...arguments_]);
        if (arguments_[0] === "verify")
          return Promise.resolve({ stdout: "", exitCode: 0 });
        if (arguments_[0] === "info")
          return Promise.resolve({ stdout: emptyInfoPlist, exitCode: 0 });
        if (arguments_[0] === "attach") {
          mountRoot = arguments_[arguments_.indexOf("-mountroot") + 1];
          return Promise.reject(
            Object.assign(new Error("could not spawn hdiutil"), {
              code: "ENOENT",
              syscall: "spawn /usr/bin/hdiutil",
              errno: -2,
            }),
          );
        }
        throw new Error(`unexpected command: ${arguments_[0] ?? ""}`);
      },
    };

    await expect(createAttachedReader(host)).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining('"code":"ENOENT"'),
      cleanup: undefined,
    });
    expect(calls.map(([operation]) => operation)).toEqual([
      "verify",
      "info",
      "attach",
    ]);
    expect(
      await realpath(mountRoot ?? "").catch(() => undefined),
    ).toBeUndefined();
  });
});

describe("native DMG command diagnostics", () => {
  it("keeps unknown attach failures unavailable with command evidence", async () => {
    await expect(
      createAttachedReader({
        run(arguments_) {
          if (arguments_[0] === "verify")
            return Promise.resolve({ stdout: "", exitCode: 0 });
          if (arguments_[0] === "info")
            return Promise.resolve({
              stdout: emptyInfoPlist,
              exitCode: 0,
            });
          return Promise.resolve({
            stdout: "attach output",
            stderr: "attach failed for an unknown reason",
            exitCode: 2,
          });
        },
      }),
    ).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringMatching(
        /"arguments":\["attach".*"exitCode":2.*"stderr":"attach failed for an unknown reason"/u,
      ),
    });
  });

  it("distinguishes child launch and host permission failures", async () => {
    await expect(
      createAttachedReader({
        run: () =>
          Promise.reject(
            Object.assign(new Error("could not launch hdiutil"), {
              code: "ENOENT",
              syscall: "spawn /usr/bin/hdiutil",
            }),
          ),
      }),
    ).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining('"code":"ENOENT"'),
    });

    await expect(
      createAttachedReader({
        run: () =>
          Promise.reject(
            Object.assign(new Error("permission denied"), {
              code: "EACCES",
              syscall: "spawn /usr/bin/hdiutil",
            }),
          ),
      }),
    ).rejects.toMatchObject({
      reason: "io",
      message: expect.stringContaining('"code":"EACCES"'),
    });
  });
});

describe("native DMG verification resource availability", () => {
  const transientFailure = {
    stdout: "",
    stderr:
      'hdiutil: verify: unable to recognize "/tmp/image.dmg" as a disk image. (Resource temporarily unavailable)\nhdiutil: verify failed - Resource temporarily unavailable\n',
    exitCode: 1,
  };

  it("settles an explicit transient refusal within the verification deadline before attaching", async () => {
    const { host, state } = createOmittedInventoryHost();
    state.inventoryMode = "listed";
    state.detachAttempts = 4;
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    const delays = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });
    const timeouts: number[] = [];
    let attempts = 0;
    const reader = await createAttachedReader({
      ...host,
      delay: delays,
      async run(arguments_, signal, options) {
        if (arguments_[0] === "verify") {
          attempts += 1;
          if (options === undefined) throw new Error("missing verify deadline");
          timeouts.push(options.timeoutMs);
          if (attempts < 5) return transientFailure;
        }
        return host.run(arguments_, signal, options);
      },
    });
    onTestFinished(() => reader.close());
    expect(attempts).toBe(5);
    expect(now).toBeGreaterThan(750);
    expect(timeouts[0]).toBeLessThanOrEqual(120_000);
    expect(timeouts.at(-1)).toBeLessThan(timeouts[0]!);
    expect(
      reader
        .provenance()
        .slice(0, 5)
        .map(({ exit_code }) => exit_code),
    ).toEqual([1, 1, 1, 1, 0]);
    expect(reader.provenance().slice(0, 1)).toMatchObject([
      {
        arguments: ["verify", "/tmp/image.dmg"],
        exit_code: 1,
        effects: ["read"],
      },
    ]);
    await reader.close();
    expect(state.attached).toBe(false);
  });

  it("bounds repeated transient refusals and never attaches an unverified image", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    const run = vi.fn(async () => {
      now += 40_000;
      return transientFailure;
    });
    const delay = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });
    const reader = new NativeDmgArtifactReader("/tmp/image.dmg", process.env, {
      run,
      delay,
    });
    await expect(entryPaths(reader)).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("Resource temporarily unavailable"),
    });
    await reader.close();
    expect(run.mock.calls).toHaveLength(3);
    expect(now).toBeGreaterThanOrEqual(120_000);
    expect(delay.mock.calls).toHaveLength(2);
    expect(reader.provenance().map(({ exit_code }) => exit_code)).toEqual([
      1, 1, 1,
    ]);
  });

  it.each([
    { phase: "inside the deadline", resumedAt: 119_750, cancelled: true },
    { phase: "past the deadline", resumedAt: 120_001, cancelled: true },
    { phase: "past the deadline", resumedAt: 120_001, cancelled: false },
  ])(
    "settles a verification wait $phase (cancelled: $cancelled)",
    async ({ resumedAt, cancelled }) => {
      const path = "/tmp/image.dmg";
      const controller = new AbortController();
      const reason = { request: "stop verification" };
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      onTestFinished(() => clock.mockRestore());
      const commands: (readonly string[])[] = [];
      const reader = new NativeDmgArtifactReader(
        path,
        {},
        {
          async run(arguments_) {
            commands.push(arguments_);
            if (commands.length > 1)
              throw new Error("unexpected verification retry");
            clock.mockReturnValue(119_500);
            return transientFailure;
          },
          async delay() {
            if (cancelled) controller.abort(reason);
            clock.mockReturnValue(resumedAt);
          },
        },
      );
      onTestFinished(() => reader.close());
      await expect(entryPaths(reader, controller.signal)).rejects.toMatchObject(
        cancelled
          ? { reason: "cancelled", cancellation: { reason } }
          : {
              reason: "unavailable",
              message: expect.stringContaining(
                "Resource temporarily unavailable",
              ),
            },
      );
      expect(commands).toEqual([["verify", path]]);
    },
  );
});

describe("native DMG permanent verification refusals", () => {
  it.each([
    ["image not recognized", "unsupported"],
    ["image not recognised", "unsupported"],
    ["image data corrupted", "integrity"],
    ["Permission denied", "io"],
    ["Input/output error", "io"],
    ["an unrecognized system failure", "unavailable"],
  ])(
    "classifies %s with its diagnostics and skips retry",
    async (diagnostic, reason) => {
      const path = "/tmp/image.dmg";
      const stdout = "verify stdout";
      const stderr = `hdiutil: verify failed - ${diagnostic}\n`;
      const run = vi.fn(async () => ({ stdout, stderr, exitCode: 1 }));
      const reader = new NativeDmgArtifactReader(
        path,
        {},
        {
          run,
          async delay() {
            throw new Error("permanent verification refusal was retried");
          },
        },
      );
      onTestFinished(() => reader.close());
      const failure = await entryPaths(reader).catch((cause: unknown) => cause);
      expect(failure).toMatchObject({
        reason,
        integrityCheck: reason === "integrity" ? "image-checksum" : undefined,
        parseFailure:
          reason === "unsupported"
            ? {
                kind: "unsupported",
                format: "dmg",
                detail: expect.stringContaining(diagnostic),
                undecodedContent: false,
              }
            : undefined,
        cause: { command: "/usr/bin/hdiutil", exitCode: 1, stdout, stderr },
        message: expect.stringContaining(
          reason === "unavailable"
            ? "do not establish the failure cause"
            : diagnostic,
        ),
      });
      const translated = translateArtifactFailure(
        "inventory_artifact",
        path,
        failure,
      );
      expect(translated).toMatchObject(
        reason === "unsupported"
          ? {
              _tag: "AnalysisTargetFailureError",
              operation: "inventory_artifact",
              path,
              failure: {
                kind: "unsupported",
                format: "dmg",
                undecodedContent: false,
                detail: expect.stringContaining(diagnostic),
              },
            }
          : {
              _tag: "ArtifactOperationError",
              operation: "inventory_artifact",
              reason,
            },
      );
      expect(run.mock.calls).toHaveLength(1);
      expect(reader.provenance()).toMatchObject([
        { arguments: ["verify", path], exit_code: 1, effects: ["read"] },
      ]);
    },
  );
});

const localizedImageRefusal = (path: string, reason: string) => ({
  stdout: "",
  stderr: `hdiutil: verify: unable to recognize ${JSON.stringify(path)} as a disk image. (${reason})\nhdiutil: verify failed - ${reason}\n`,
  exitCode: 1,
});

describe("native DMG localized verification diagnostics", () => {
  it("classifies a localized checksum mismatch from the untranslated status line", async () => {
    const run = vi.fn(async () => ({
      stdout: "",
      stderr:
        'Calculando suma de disco entero (partición desconocida: 0)…\ndisco entero (partición desconocida:: calculado CRC32 $3816B077, esperado   CRC32 $A738EA1C\nhdiutil: verify: checksum of "/tmp/image.dmg" is INVALID\nhdiutil: verify failed - suma no válida\n',
      exitCode: 1,
    }));
    await expect(createAttachedReader({ run })).rejects.toMatchObject({
      reason: "integrity",
      message: expect.stringContaining("suma no válida"),
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a malformed image", "imagen no reconocida"],
    ["a transiently busy image", "Recurso no disponible temporalmente"],
  ])(
    "keeps a localized refusal of a readable target unknown and retries it like %s could be",
    async (_target, reason) => {
      const root = await createTestTempDirectory("rea-localized-dmg-readable-");
      const path = join(root, "image.dmg");
      await writeFile(path, "This may or may not be a disk image.\n");
      const run = vi.fn(async () => localizedImageRefusal(path, reason));
      const delay = vi.fn(async () => {});
      const reader = new NativeDmgArtifactReader(path, process.env, {
        run,
        delay,
      });
      await expect(entryPaths(reader)).rejects.toMatchObject({
        reason: "unavailable",
        message: expect.stringContaining(reason),
      });
      await reader.close();
      expect(run.mock.calls).toHaveLength(3);
      expect(delay.mock.calls).toEqual([[250], [500]]);
      expect(reader.provenance().map(({ exit_code }) => exit_code)).toEqual([
        1, 1, 1,
      ]);
    },
  );

  it("attaches after a localized transient refusal clears", async () => {
    const { host, state } = createOmittedInventoryHost();
    state.inventoryMode = "listed";
    state.detachAttempts = 4;
    const root = await createTestTempDirectory("rea-localized-dmg-transient-");
    const path = join(root, "image.dmg");
    await writeFile(path, "A disk image that is briefly busy.\n");
    let attempts = 0;
    const reader = await createAttachedReader(
      {
        ...host,
        delay: async () => {},
        async run(arguments_, signal, options) {
          if (arguments_[0] === "verify") {
            attempts += 1;
            if (attempts === 1)
              return localizedImageRefusal(
                path,
                "Recurso no disponible temporalmente",
              );
          }
          return host.run(arguments_, signal, options);
        },
      },
      { path },
    );
    onTestFinished(() => reader.close());
    expect(attempts).toBe(2);
    await reader.close();
    expect(state.attached).toBe(false);
  });

  it("classifies a localized refusal of a missing target as an I/O failure", async () => {
    const root = await createTestTempDirectory("rea-localized-dmg-io-");
    const path = join(root, "missing.dmg");
    const run = vi.fn(async () =>
      localizedImageRefusal(path, "No existe este archivo o directorio"),
    );
    const delay = vi.fn(async () => {});
    await expect(
      createAttachedReader({ run, delay }, { path }),
    ).rejects.toMatchObject({
      reason: "io",
      message: expect.stringContaining("No existe este archivo o directorio"),
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "does not block on a target replaced by a named pipe",
    async () => {
      const root = await createTestTempDirectory("rea-localized-dmg-fifo-");
      const path = join(root, "image.dmg");
      await execFileOutput("mkfifo", [path]);
      const run = vi.fn(async () =>
        localizedImageRefusal(path, "imagen no reconocida"),
      );
      await expect(
        createAttachedReader(
          {
            run,
            delay: async () => {},
          },
          { path },
        ),
      ).rejects.toMatchObject({ reason: "unavailable" });
      expect(run).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps a localized failure without an untranslated status line unavailable", async () => {
    const run = vi.fn(async () => ({
      stdout: "",
      stderr: "hdiutil: verify failed - error desconocido\n",
      exitCode: 1,
    }));
    await expect(createAttachedReader({ run })).rejects.toMatchObject({
      reason: "unavailable",
    });
  });
});

describe("native DMG localized verification cleanup", () => {
  it("preserves cancellation that arrives before the localized target probe", async () => {
    const root = await createTestTempDirectory("rea-localized-dmg-cancel-");
    const path = join(root, "image.dmg");
    await writeFile(
      path,
      "Readable target; hdiutil refusal remains ambiguous.\n",
    );
    const controller = new AbortController();
    const run = vi.fn(async () => {
      controller.abort(new Error("cancel localized verification"));
      return localizedImageRefusal(path, "Recurso no disponible temporalmente");
    });
    const delay = vi.fn(async () => {});
    await expect(
      createAttachedReader(
        {
          run,
          delay,
        },
        { path, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it("retains a failed verification-probe close for reader cleanup", async () => {
    const root = await createTestTempDirectory("rea-localized-dmg-close-");
    const path = join(root, "image.dmg");
    await writeFile(
      path,
      "Readable target; hdiutil refusal remains ambiguous.\n",
    );
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementationOnce(() =>
        Promise.reject(new Error("injected probe descriptor close failure")),
      );
    try {
      const reader = new NativeDmgArtifactReader(path, process.env, {
        run: async () => localizedImageRefusal(path, "imagen no reconocida"),
        delay: async () => {},
      });
      await expect(entryPaths(reader)).rejects.toMatchObject({
        reason: "unavailable",
        message: expect.stringContaining("imagen no reconocida"),
        cleanup: {
          resources: expect.arrayContaining([
            `DMG verification target descriptor ${path}`,
          ]),
        },
      });
      await reader.close();
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      close.mockRestore();
    }
  });
});

describe("native DMG checksum-free images", () => {
  it("attaches after hdiutil reports no stored checksum and reports integrity as unverified", async () => {
    const { host, state } = createOmittedInventoryHost();
    state.inventoryMode = "listed";
    state.detachAttempts = 4;
    const verify = vi.fn(async () => ({
      stdout: "",
      stderr: 'hdiutil: verify: "/tmp/image.dmg" has no checksum.\n',
      exitCode: 1,
    }));
    const reader = new NativeDmgArtifactReader("/tmp/image.dmg", process.env, {
      ...host,
      run: (arguments_, signal, options) =>
        arguments_[0] === "verify"
          ? verify()
          : host.run(arguments_, signal, options),
    });
    onTestFinished(() => reader.close());
    const coverage: ArtifactReaderTraversal[] = [];
    const paths: string[] = [];
    for await (const entry of reader.entries(undefined, {
      onCoverage: (observed) => coverage.push(observed),
    }))
      paths.push(entry.path);

    expect(paths).toContain("image.dmg/Fixture/hello.txt");
    expect(verify).toHaveBeenCalledTimes(1);
    expect(coverage).toEqual([
      {
        status: "complete",
        limitations: [
          expect.stringMatching(
            /no stored checksum .* integrity was not verified/u,
          ),
        ],
      },
      { status: "complete", limitations: [] },
    ]);
    expect(
      reader
        .provenance()
        .map(({ arguments: [operation], exit_code }) => [operation, exit_code]),
    ).toEqual([
      ["verify", 1],
      ["attach", 0],
    ]);
    await reader.close();
    expect(state.attached).toBe(false);
  });
});

describe("native DMG real verification diagnostics", () => {
  it.skipIf(process.platform !== "darwin")(
    "classifies a real hdiutil verify refusal as a format failure with captured output",
    async () => {
      const root = await createTestTempDirectory("rea-invalid-dmg-");
      const path = join(root, "invalid.dmg");
      await writeFile(path, "This is not a disk image.\n");
      const failure = await createAttachedReader(undefined, { path }).catch(
        (cause: unknown) => cause,
      );
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      if (!(failure instanceof ArtifactReaderFailure)) return;
      expect(failure.reason).toBe(
        /verify failed - image not recogni[sz]ed/u.test(failure.message)
          ? "unsupported"
          : "unavailable",
      );
      expect(failure.message).toContain('"command":"/usr/bin/hdiutil"');
      expect(failure.message).toContain('"arguments":["verify"');
      expect(failure.message).toContain('"exitCode":1');
      expect(failure.message).toContain('"stdout":""');
      expect(failure.message).toContain('"stderr":"');
    },
  );

  it.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)(
    "classifies real hdiutil target access failures as I/O, separately from malformed images",
    async () => {
      const root = await createTestTempDirectory("rea-dmg-target-errors-");
      const missingPath = join(root, "missing.dmg");
      const unreadablePath = join(root, "unreadable.dmg");
      await writeFile(unreadablePath, "not a disk image\n");
      await chmod(unreadablePath, 0);
      try {
        for (const path of [missingPath, unreadablePath]) {
          const expectedDiagnostic = `hdiutil: verify: unable to recognize ${JSON.stringify(path)} as a disk image.`;
          const failure = await createAttachedReader(undefined, { path }).catch(
            (cause: unknown) => cause,
          );
          expect(failure).toBeInstanceOf(ArtifactReaderFailure);
          if (!(failure instanceof ArtifactReaderFailure)) continue;
          expect(failure.reason).toBe("io");
          expect(failure.message).toContain('"command":"/usr/bin/hdiutil"');
          expect(failure.message).toContain('"arguments":["verify"');
          expect(failure.message).toContain('"exitCode":1');
          expect(failure.message).toContain('"stdout":""');
          expect(failure.message).toContain("unable to recognize");
          expect(failure.cause).toMatchObject({
            command: "/usr/bin/hdiutil",
            exitCode: 1,
            stderr: expect.stringContaining(expectedDiagnostic) as unknown,
          });
        }
      } finally {
        await chmod(unreadablePath, 0o600);
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "classifies a checksum mismatch in an hdiutil-created DMG as an integrity failure",
    async () => {
      const root = await createTestTempDirectory(
        "rea-dmg-checksum-corruption-",
      );
      const writableImagePath = join(root, "writable.dmg");
      const imagePath = join(root, "fixture.dmg");
      await execFileOutput("/usr/bin/hdiutil", [
        "create",
        "-quiet",
        "-size",
        "1m",
        "-layout",
        "NONE",
        "-type",
        "UDIF",
        writableImagePath,
      ]);
      await execFileOutput("/usr/bin/hdiutil", [
        "convert",
        "-quiet",
        writableImagePath,
        "-format",
        "UDRO",
        "-o",
        imagePath,
      ]);
      const valid = await execFileOutput("/usr/bin/hdiutil", [
        "verify",
        imagePath,
      ]);
      expect(valid.stderr).toContain("is VALID");

      const image = await readFile(imagePath);
      const footer = image.subarray(-512);
      expect(footer.subarray(0, 4).toString("ascii")).toBe("koly");
      const dataForkOffset = Number(footer.readBigUInt64BE(24));
      const dataForkLength = Number(footer.readBigUInt64BE(32));
      expect(dataForkLength).toBeGreaterThan(4096);
      const corruptionOffset = dataForkOffset + 4096;
      expect(corruptionOffset).toBeLessThan(dataForkOffset + dataForkLength);
      const originalByte = image[corruptionOffset];
      if (originalByte === undefined)
        throw new Error("expected a byte in the generated image data fork");
      image[corruptionOffset] = originalByte ^ 0x01;
      await writeFile(imagePath, image);

      const failure = await createAttachedReader(undefined, {
        path: imagePath,
      }).catch((cause: unknown) => cause);
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      if (!(failure instanceof ArtifactReaderFailure)) return;
      expect(failure.reason).toBe("integrity");
      expect(failure.integrityCheck).toBe("image-checksum");
      expect(failure.message).toContain('"command":"/usr/bin/hdiutil"');
      expect(failure.message).toContain('"arguments":["verify"');
      expect(failure.message).toContain('"exitCode":1');
      expect(failure.message).toContain("CRC32");
      expect(failure.message).toContain("is INVALID");
      expect(failure.cause).toMatchObject({
        command: "/usr/bin/hdiutil",
        exitCode: 1,
        stderr: expect.stringContaining("is INVALID") as unknown,
      });
    },
  );
});

it("owns the canonical mount root and detaches each observed whole image once", async () => {
  const image = mountedImageHost({
    contents: "hello",
    entities: (mountPoint) => [
      { "dev-entry": "/dev/disk41" },
      { "dev-entry": "/dev/disk41s1" },
      { "dev-entry": "/dev/disk41s2", "mount-point": mountPoint },
      { "dev-entry": "/dev/disk42" },
      { "dev-entry": "/dev/disk42s1" },
    ],
  });
  const reader = await createAttachedReader(image.host);
  const { mountRoot } = image.state;
  expect(mountRoot).toBe(await realpath(mountRoot));
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry.path);
    expect(entries).toContain("image.dmg/Fixture/hello.txt");
  } finally {
    await reader.close();
  }
  expect(image.detached()).toEqual([
    ["detach", "/dev/disk42"],
    ["detach", "/dev/disk41"],
  ]);
});

const apfsHost = (
  stillListed: readonly string[],
  listedInfoReads = Infinity,
) => {
  const calls: string[][] = [];
  let infoReads = 0;
  const mount = createMountFixture();
  let mountPoint: string | undefined;
  let attached = false;
  const host: NativeDmgHost = {
    delay: () => Promise.resolve(),
    async run(arguments_) {
      calls.push([...arguments_]);
      if (arguments_[0] === "detach" && arguments_[1] === "/dev/disk4")
        throw new Error("hdiutil: detach failed - No such file or directory");
      if (arguments_[0] === "info")
        return {
          stdout: build({
            images: !attached
              ? []
              : infoReads++ === 0
                ? [
                    {
                      "image-path": "/tmp/image.dmg",
                      "system-entities": [
                        { "dev-entry": "/dev/disk4" },
                        { "dev-entry": "/dev/disk4s1" },
                        {
                          "dev-entry": "/dev/disk5s1",
                          ...(mountPoint === undefined
                            ? {}
                            : { "mount-point": mountPoint }),
                        },
                        { "dev-entry": "/dev/disk5" },
                      ],
                    },
                  ]
                : stillListed.length === 0 || infoReads > listedInfoReads + 1
                  ? []
                  : [
                      {
                        "image-path": "/tmp/image.dmg",
                        "system-entities": stillListed.map((device) => ({
                          "dev-entry": device,
                        })),
                      },
                    ],
          }),
          exitCode: 0,
        };
      if (arguments_[0] !== "attach") return { stdout: "", exitCode: 0 };
      ({ mountPoint } = await mount.createVolume(arguments_));
      attached = true;
      return {
        stdout: attachPlist([
          { "dev-entry": "/dev/disk4" },
          { "dev-entry": "/dev/disk4s1" },
          { "dev-entry": "/dev/disk5s1", "mount-point": mountPoint },
          { "dev-entry": "/dev/disk5" },
        ]),
        exitCode: 0,
      };
    },
  };
  return { calls, host };
};

const singleDeviceHost = (busy: (attempt: number) => boolean) => {
  const image = mountedImageHost({
    contents: "owned observation",
    on: {
      detach: () => {
        state.attempts += 1;
        return busy(state.attempts)
          ? {
              stdout: "",
              stderr: "hdiutil: detach failed - Resource busy",
              exitCode: 16,
            }
          : undefined;
      },
    },
  });
  const state: MountState & { attempts: number; waits: number[] } =
    Object.assign(image.state, { attempts: 0, waits: [] });
  const host: NativeDmgHost = {
    ...image.host,
    delay: (milliseconds) => {
      state.waits.push(milliseconds);
      return Promise.resolve();
    },
  };
  return { host, state };
};

const closeApfsFixture = async (
  ...listing: Parameters<typeof apfsHost>
): Promise<{
  readonly reader: NativeDmgArtifactReader;
  readonly cleanup: readonly string[][];
}> => {
  const { calls, host } = apfsHost(...listing);
  const reader = await createAttachedReader(host);
  await reader.close();
  return {
    reader,
    cleanup: calls
      .slice(calls.findIndex((call) => call[0] === "attach") + 1)
      .slice(1),
  };
};

describe("APFS disk image detach", () => {
  it("accepts an image disk that its container detach already ejected", async () => {
    const { reader, cleanup } = await closeApfsFixture([]);
    expect(cleanup).toEqual([
      ["detach", "/dev/disk5"],
      ["detach", "/dev/disk4"],
      ["info", "-plist"],
    ]);
    expect(reader.provenance().map(({ arguments: args }) => args[0])).toEqual([
      "verify",
      "attach",
      "detach",
    ]);
  });

  it("still fails when the device that rejected detach remains attached", async () => {
    const { host } = apfsHost(["/dev/disk4", "/dev/disk4s1"]);
    const reader = await createAttachedReader(host);
    await expect(reader.close()).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("No such file or directory"),
      cleanup: {
        resources: expect.arrayContaining([
          "DMG device /dev/disk4",
          expect.stringMatching(/^DMG mount root /u),
        ]),
      },
    });
  });

  it("retains a failed attachment and its mount root until a later close detaches it", async () => {
    let busy = true;
    const { host, state } = singleDeviceHost(() => busy);
    const reader = await createAttachedReader(host);
    await expect(reader.close()).rejects.toMatchObject({
      reason: "unavailable",
    });
    const { mountRoot } = state;
    expect
      .soft(
        await readFile(join(mountRoot, "Fixture", "hello.txt"), "utf8").catch(
          () => undefined,
        ),
      )
      .toBe("owned observation");
    busy = false;
    await reader.close();
    expect.soft(state.attached).toBe(false);
    await expect(
      readFile(join(mountRoot, "Fixture", "hello.txt")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("DMG detach recheck", () => {
  it("accepts an ejected device that hdiutil listed once more after its failed detach", async () => {
    const { cleanup } = await closeApfsFixture(
      ["/dev/disk4", "/dev/disk4s1"],
      1,
    );
    expect(cleanup).toEqual([
      ["detach", "/dev/disk5"],
      ["detach", "/dev/disk4"],
      ["info", "-plist"],
      ["info", "-plist"],
    ]);
  });

  it("detaches a device that was busy on its first attempt within one close", async () => {
    const { host, state } = singleDeviceHost((attempt) => attempt === 1);
    const reader = await createAttachedReader(host);
    await reader.close();
    expect(state).toMatchObject({
      attempts: 2,
      attached: false,
      waits: [250],
    });
    await expect(
      readFile(join(state.mountRoot, "Fixture", "hello.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
