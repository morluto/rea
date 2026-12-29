import { createHash } from "node:crypto";
import { link, lstat, open, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { adbDouble } from "../../../support/adb/adbProcessDouble.js";

import { AdbProvider } from "../../../../src/adb/AdbProvider.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { primaryAnalysisError } from "../../../../src/domain/analysisErrorBase.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { PrivateRuntimeRoot } from "../../../../src/process/PrivateRuntimeRoot.js";

vi.mock("../../../../src/adb/AdbProcess.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../../src/adb/AdbProcess.js")
  >()),
  runAdbProcess: (await import("../../../support/adb/adbProcessDouble.js"))
    .runAdbProcessDouble,
}));
vi.mock("../../../../src/adb/AdbServer.js", () => ({
  startAdbServer: async () => ({ ok: true, value: undefined }),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: vi.fn(actual.link),
    open: vi.fn(actual.open),
    rm: vi.fn(actual.rm),
  };
});

const actualFs =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

afterEach(() => vi.restoreAllMocks());

const hardLinksUnsupported = () =>
  Object.assign(new Error("hard links are unsupported"), { code: "EPERM" });

const capture = (
  provider: AdbProvider,
  directory: string,
  signal?: AbortSignal,
) =>
  provider.execute(
    {
      operation: "capture_adb_screen",
      input: { serial: "device", output_directory: directory },
    },
    signal === undefined ? {} : { signal },
  );

const fixture = async (
  onCapture?: () => void,
  options: { readonly notice?: string } = {},
) => {
  const root = await createTestTempDirectory("rea-adb-screen-cancel-");
  const binary = join(root, "adb");
  const stdout = `Android Debug Bridge version 1.0.41\nVersion 34.0.5-stub\nInstalled as ${binary}\n`;
  adbDouble.version.mockResolvedValue({
    stdout,
    stderr: "",
  });
  const provider = new AdbProvider({ environment: { REA_ADB_PATH: binary } });
  onTestFinished(() => provider.close());
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64",
  );
  const screencap =
    options.notice === undefined
      ? png
      : Buffer.concat([Buffer.from(`${options.notice}\n`), png]);
  adbDouble.device.mockImplementationOnce(async () => {
    onCapture?.();
    return { stdout: screencap, stderr: Buffer.alloc(0) };
  });
  const output = join(root, "captures");
  const destination = join(output, "screen.png");
  return {
    root,
    provider,
    png,
    output,
    destination,
    expectUnpublished: () =>
      expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" }),
    expectPublished: async () =>
      expect(Buffer.compare(await readFile(destination), png)).toBe(0),
    expectReceipt: (error: { readonly partialObservation?: unknown }) =>
      expect(parseEvidence(error.partialObservation)).toMatchObject({
        operation: "capture_adb_screen",
        confidence: "observed",
        normalized_result: { local_path: destination, bytes: png.byteLength },
      }),
  };
};

test("does not publish a screen capture cancelled before the commit point", async () => {
  const controller = new AbortController();
  const abortReason = new Error("caller stopped after screencap");
  const f = await fixture(() => controller.abort(abortReason));
  const result = await capture(f.provider, f.output, controller.signal);
  if (result.ok) throw new Error("expected cancellation");
  expect(primaryAnalysisError(result.error)._tag).toBe(
    "AnalysisCancelledError",
  );
  expect(result.error.cause).toBe(abortReason);
  await f.expectUnpublished();
  await f.provider.close();
});

test("retains a committed screen capture receipt when cancellation arrives after commit", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const abortReason = new Error("caller stopped after screen commit");
  vi.mocked(link).mockImplementationOnce(async (...args) => {
    await actualFs.link(...args);
    controller.abort(abortReason);
  });
  const result = await capture(f.provider, f.output, controller.signal);
  if (result.ok) throw new Error("expected cancellation");
  expect(primaryAnalysisError(result.error)._tag).toBe(
    "AnalysisCancelledError",
  );
  expect(result.error.cause).toBe(abortReason);
  const evidence = parseEvidence(result.error.partialObservation);
  expect(evidence).toMatchObject({
    provider: { id: "adb" },
    operation: "capture_adb_screen",
    confidence: "observed",
    parameters: { serial: "device", output_directory: f.output },
    normalized_result: {
      local_path: f.destination,
      bytes: f.png.byteLength,
      sha256: createHash("sha256").update(f.png).digest("hex"),
      width: 1,
      height: 1,
    },
  });
  await f.expectPublished();
  await f.provider.close();
});

test.each([1, 2])(
  "resolves a staged screen error after %i close faults",
  async (closeFaults) => {
    const f = await fixture();
    let stagedPath: string | undefined;
    let stagedRoot: string | undefined;
    let closeAttempts = 0;
    let rawHandle: Awaited<ReturnType<typeof actualFs.open>> | undefined;
    const closeHandleIdentities: Awaited<ReturnType<typeof actualFs.open>>[] =
      [];
    vi.mocked(open).mockImplementation(async (...args) => {
      const path = String(args[0]);
      const handle = await actualFs.open(...args);
      if (basename(path) === "screen.png" && path.includes(".rea-screen-")) {
        stagedPath = path;
        stagedRoot = dirname(path);
        rawHandle = handle;
        const close = handle.close.bind(handle);
        handle.close = async () => {
          closeAttempts += 1;
          closeHandleIdentities.push(handle);
          if (closeAttempts <= closeFaults)
            throw new Error("controlled staged screen close fault");
          await close();
        };
      }
      return handle;
    });

    const result = await capture(f.provider, f.output);
    if (result.ok) throw new Error("expected staged screen cleanup failure");
    const originatingError = result.error;
    const originatingCause = originatingError.cause;
    expect(originatingError.cleanupIncomplete).toBe(closeFaults === 2);
    expect(originatingError.partialObservation).toBeUndefined();
    expect(closeAttempts).toBe(2);
    expect(stagedPath).toBeDefined();
    expect(stagedRoot).toBeDefined();
    if (closeFaults === 2) expect(rawHandle?.fd).toBeGreaterThanOrEqual(0);
    else expect(rawHandle?.fd).toBe(-1);
    expect(closeHandleIdentities).toHaveLength(2);
    expect(closeHandleIdentities.every((handle) => handle === rawHandle)).toBe(
      true,
    );
    if (closeFaults === 2)
      await expect(lstat(stagedRoot!)).resolves.toBeDefined();
    else
      await expect(lstat(stagedRoot!)).rejects.toMatchObject({
        code: "ENOENT",
      });
    await f.expectUnpublished();

    const linkedCleanupError = (
      closeFaults === 2
        ? (originatingCause as AggregateError).errors[0]
        : originatingError
    ) as {
      readonly cause: unknown;
      readonly cleanupIncomplete: boolean;
    };
    const originalCloseCause = linkedCleanupError.cause;
    expect(linkedCleanupError.cleanupIncomplete).toBe(closeFaults === 2);
    await f.provider.close();
    expect(closeAttempts).toBe(closeFaults + 1);
    expect(closeHandleIdentities.every((handle) => handle === rawHandle)).toBe(
      true,
    );
    expect(linkedCleanupError.cleanupIncomplete).toBe(false);
    expect(linkedCleanupError.cause).toBe(originalCloseCause);
    expect(originatingError.cleanupIncomplete).toBe(false);
    expect(originatingError.cause).toBe(originatingCause);
    await expect(lstat(stagedRoot!)).rejects.toMatchObject({ code: "ENOENT" });
    await f.expectUnpublished();
  },
);

test("retains the committed receipt and cleanup observation when cancellation races with root cleanup", async () => {
  const f = await fixture();
  const runtime = await PrivateRuntimeRoot.create({
    prefix: "rea-adb-receipt-",
  });
  const controller = new AbortController();
  const abortReason = new Error("caller stopped after screen commit");
  let closeAttempts = 0;
  const provider = new AdbProvider({
    environment: { REA_ADB_PATH: join(f.root, "adb") },
    createRuntimeRoot: async () => ({
      path: runtime.path,
      close: async () => {
        closeAttempts += 1;
        if (closeAttempts === 1) throw new Error("controlled cleanup fault");
        await runtime.close();
      },
    }),
  });
  vi.mocked(link).mockImplementationOnce(async (...args) => {
    await actualFs.link(...args);
    controller.abort(abortReason);
  });
  const result = await capture(provider, f.output, controller.signal);
  if (result.ok) throw new Error("expected cancellation");
  expect(primaryAnalysisError(result.error)._tag).toBe(
    "AnalysisCancelledError",
  );
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cause).toBeInstanceOf(AggregateError);
  const causes = (result.error.cause as AggregateError).errors as [
    { readonly cause: unknown },
    { readonly cleanupIncomplete: boolean },
  ];
  expect(causes[0].cause).toBe(abortReason);
  expect(causes[1].cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toContain(runtime.path);
  f.expectReceipt(result.error);
  await f.expectPublished();
  await provider.close();
  expect(closeAttempts).toBe(2);
  expect(result.error.cleanupIncomplete).toBe(false);
});

test("publishes screen captures when the output filesystem does not support hard links", async () => {
  const notice =
    "[Warning] Multiple displays were found, but no display id was specified!";
  const f = await fixture(undefined, { notice });
  vi.mocked(link).mockRejectedValueOnce(hardLinksUnsupported());
  const result = await capture(f.provider, f.output);
  if (!result.ok) throw result.error;
  expect(result.value.rawResult).toEqual({ screencap_notice: notice });
  expect(result.value.limitations).toContain(
    "screencap printed a notice before the PNG; screen.png contains only the PNG. When several displays exist, screencap chooses one itself. The full notice is in raw_result.screencap_notice",
  );
  await f.expectPublished();
  await f.provider.close();
});

test("does not replace a destination created after the initial existence check", async () => {
  const f = await fixture();
  vi.mocked(link).mockImplementationOnce(async () => {
    await actualFs.writeFile(f.destination, "caller-owned");
    throw hardLinksUnsupported();
  });
  const result = await capture(f.provider, f.output);
  expect(result.ok).toBe(false);
  expect(await readFile(f.destination, "utf8")).toBe("caller-owned");
  await f.provider.close();
});

test("cancellation after a failed hard link but before exclusive creation does not publish", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const abortReason = new Error("caller stopped before exclusive creation");
  vi.mocked(link).mockImplementationOnce(async () => {
    controller.abort(abortReason);
    throw hardLinksUnsupported();
  });
  const result = await capture(f.provider, f.output, controller.signal);
  if (result.ok) throw new Error("expected cancellation");
  expect(primaryAnalysisError(result.error)._tag).toBe(
    "AnalysisCancelledError",
  );
  expect(result.error.cause).toBe(abortReason);
  await f.expectUnpublished();
  await f.provider.close();
});

test("retains a receipt when cancellation arrives after exclusive output creation", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const abortReason = new Error("caller stopped after exclusive creation");
  vi.mocked(link).mockRejectedValueOnce(hardLinksUnsupported());
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await actualFs.open(...args);
    if (String(args[0]) === f.destination) controller.abort(abortReason);
    return handle;
  });
  const result = await capture(f.provider, f.output, controller.signal);
  if (result.ok) throw new Error("expected cancellation");
  expect(primaryAnalysisError(result.error)._tag).toBe(
    "AnalysisCancelledError",
  );
  expect(result.error.cause).toBe(abortReason);
  f.expectReceipt(result.error);
  await f.expectPublished();
  await f.provider.close();
});

test("closes and retains ownership when exclusive output stat fails", async () => {
  const f = await fixture();
  let handleOpen = false;
  let statAttempts = 0;
  let removeAttempts = 0;
  let closeAttempts = 0;
  vi.mocked(link).mockRejectedValueOnce(hardLinksUnsupported());
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await actualFs.open(...args);
    if (String(args[0]) !== f.destination) return handle;
    handleOpen = true;
    return new Proxy(handle, {
      get(target, property) {
        if (property === "stat")
          return async () => {
            statAttempts += 1;
            if (statAttempts <= 2)
              throw new Error("controlled descriptor stat fault");
            return target.stat();
          };
        if (property === "close")
          return async () => {
            closeAttempts += 1;
            await target.close();
            handleOpen = false;
          };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
  const result = await capture(f.provider, f.output);
  if (result.ok) throw new Error("expected stat failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toContain(f.destination);
  expect(closeAttempts).toBe(0);
  expect(handleOpen).toBe(true);
  expect(Buffer.compare(await readFile(f.destination), Buffer.alloc(0))).toBe(
    0,
  );
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (String(path) === f.destination && ++removeAttempts === 1)
      throw new Error("controlled rollback removal fault");
    return actualFs.rm(path, options);
  });
  await expect(f.provider.close()).rejects.toBeDefined();
  expect(statAttempts).toBe(3);
  expect(closeAttempts).toBe(1);
  expect(handleOpen).toBe(false);
  await f.provider.close();
  expect(statAttempts).toBe(3);
  expect(closeAttempts).toBe(1);
  expect(result.error.cleanupIncomplete).toBe(false);
  await f.expectUnpublished();
});

test("waits for descriptor close before rolling back an incomplete exclusive output", async () => {
  const f = await fixture();
  let handleOpen = false;
  let closeAttempts = 0;
  const removeWhileOpen: string[] = [];
  vi.mocked(link).mockRejectedValueOnce(hardLinksUnsupported());
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await actualFs.open(...args);
    if (String(args[0]) !== f.destination) return handle;
    handleOpen = true;
    return new Proxy(handle, {
      get(target, property) {
        if (property === "writeFile")
          return async () => {
            throw new Error("controlled screen write fault");
          };
        if (property === "close")
          return async () => {
            closeAttempts += 1;
            if (closeAttempts === 1)
              throw new Error("controlled descriptor close fault");
            await target.close();
            handleOpen = false;
          };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (String(path) === f.destination && handleOpen)
      removeWhileOpen.push(String(path));
    return actualFs.rm(path, options);
  });
  const result = await capture(f.provider, f.output);
  if (result.ok) throw new Error("expected write failure");
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(result.error.cause).toBeInstanceOf(AggregateError);
  expect(result.error.cleanupResources).toContain(f.destination);
  expect(closeAttempts).toBe(2);
  expect(removeWhileOpen).toEqual([]);
  await f.expectUnpublished();
  await f.provider.close();
});

const exclusiveScreenCloseFixture = async (
  fails: (attempt: number) => boolean,
) => {
  const f = await fixture();
  let closeAttempts = 0;
  vi.mocked(link).mockRejectedValueOnce(hardLinksUnsupported());
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await actualFs.open(...args);
    if (String(args[0]) !== f.destination) return handle;
    return new Proxy(handle, {
      get(target, property) {
        if (property === "close")
          return async () => {
            if (fails(++closeAttempts))
              throw new Error("controlled descriptor close fault");
            await target.close();
          };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
  return { ...f, closeAttempts: () => closeAttempts };
};

test.each([false, true])(
  "preserves the completed receipt after handle recovery with root failure %s",
  async (rootFails) => {
    const f = await exclusiveScreenCloseFixture((attempt) => attempt === 1);
    let runtimePath: string | undefined;
    if (rootFails)
      vi.spyOn(PrivateRuntimeRoot.prototype, "close").mockImplementationOnce(
        async function (this: PrivateRuntimeRoot) {
          runtimePath = this.path;
          throw new Error("controlled workspace removal fault");
        },
      );
    const result = await capture(f.provider, f.output);
    if (result.ok) throw new Error("expected close failure");
    f.expectReceipt(result.error);
    expect(result.error.cleanupIncomplete).toBe(rootFails);
    if (rootFails) expect(result.error.cleanupResources).toEqual([runtimePath]);
    await f.expectPublished();
    expect(f.closeAttempts()).toBe(2);
    await f.provider.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    if (runtimePath !== undefined)
      await expect(
        readFile(join(runtimePath, "screen.png")),
      ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("keeps a sticky publication close failure until provider close retries its owner", async () => {
  let allowClose = false;
  const f = await exclusiveScreenCloseFixture(() => !allowClose);
  const result = await capture(f.provider, f.output);
  if (result.ok) throw new Error("expected close failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toContain(
    `${f.destination} (ADB publication handle)`,
  );
  f.expectReceipt(result.error);
  await f.expectPublished();
  expect(f.closeAttempts()).toBe(2);
  const linkedFailure = (result.error.cause as AggregateError).errors[0] as {
    readonly cleanupIncomplete: boolean;
  };
  expect(linkedFailure.cleanupIncomplete).toBe(true);
  allowClose = true;
  await f.provider.close();
  expect(f.closeAttempts()).toBe(3);
  expect(linkedFailure.cleanupIncomplete).toBe(false);
  expect(result.error.cleanupIncomplete).toBe(false);
  await f.expectPublished();
});

test("resolves an admission cleanup error when the retained runtime-root lease closes", async () => {
  let allowClose = false;
  const f = await exclusiveScreenCloseFixture(() => !allowClose);
  const first = await capture(f.provider, f.output);
  if (first.ok) throw new Error("expected publication close failure");
  expect(first.error.cleanupIncomplete).toBe(true);
  expect(f.closeAttempts()).toBe(2);

  const admission = await capture(f.provider, f.output);
  if (admission.ok) throw new Error("expected retained cleanup refusal");
  const admissionError = admission.error;
  expect(admissionError.cleanupIncomplete).toBe(true);
  expect(f.closeAttempts()).toBe(3);

  allowClose = true;
  await f.provider.close();
  expect(f.closeAttempts()).toBe(4);
  expect(admissionError.cleanupIncomplete).toBe(false);
  expect(admissionError.cause).toBeInstanceOf(AggregateError);
  await f.expectPublished();
});

test("resolves the provider close aggregate after its failed root owner recovers", async () => {
  let allowClose = false;
  const f = await exclusiveScreenCloseFixture(() => !allowClose);
  const result = await capture(f.provider, f.output);
  if (result.ok) throw new Error("expected publication close failure");
  expect(result.error.cleanupIncomplete).toBe(true);

  const closeError = await f.provider.close().catch((cause: unknown) => cause);
  expect(closeError).toMatchObject({ cleanupIncomplete: true });
  expect(f.closeAttempts()).toBe(3);

  allowClose = true;
  await f.provider.close();
  expect(f.closeAttempts()).toBe(4);
  expect(closeError).toMatchObject({ cleanupIncomplete: false });
  expect(result.error.cleanupIncomplete).toBe(false);
  await f.expectPublished();
});

test("retains incomplete cleanup on a cancelled capture while keeping cancellation typed", async () => {
  const f = await fixture();
  const runtime = await PrivateRuntimeRoot.create({
    prefix: "rea-adb-cancel-",
  });
  const controller = new AbortController();
  let closeAttempts = 0;
  const provider = new AdbProvider({
    environment: { REA_ADB_PATH: join(f.root, "adb") },
    createRuntimeRoot: async () => {
      controller.abort();
      return {
        path: runtime.path,
        close: async () => {
          closeAttempts += 1;
          if (closeAttempts === 1) throw new Error("controlled cleanup fault");
          await runtime.close();
        },
      };
    },
  });
  const result = await capture(
    provider,
    join(f.root, "cancelled"),
    controller.signal,
  );
  if (result.ok) throw new Error("expected cancellation");
  expect(primaryAnalysisError(result.error)._tag).toBe(
    "AnalysisCancelledError",
  );
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toContain(runtime.path);
  await provider.close();
  expect(closeAttempts).toBe(2);
});
