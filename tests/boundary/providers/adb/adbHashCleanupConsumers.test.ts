import { createHash } from "node:crypto";
import { readFile, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { adbDouble } from "../../../support/adb/adbProcessDouble.js";

import { AdbProvider } from "../../../../src/adb/AdbProvider.js";
import * as regularFile from "../../../../src/filesystem/RegularFile.js";
import { OwnedFileHandle } from "../../../../src/filesystem/OwnedFileHandle.js";
import { AnalysisCancelledError } from "../../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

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

afterEach(() => vi.restoreAllMocks());

const pulled = Buffer.from("pulled bytes");
const baseApk = Buffer.from("the base APK holds other bytes");
const digestOf = (bytes: Buffer) => ({
  bytes: bytes.byteLength,
  sha256: createHash("sha256").update(bytes).digest("hex"),
});
const digested = digestOf(pulled);

const fixture = async (apks = ["base.apk", "split.apk"]) => {
  const root = await createTestTempDirectory("rea-adb-hash-consumer-");
  const binary = join(root, "adb");
  adbDouble.version.mockImplementation(async () => {
    const stdout = `Android Debug Bridge version 1.0.41\nVersion 34.0.5-stub\nInstalled as ${binary}\n`;
    return {
      stdout,
      stderr: "",
    };
  });
  adbDouble.device.mockImplementation(async (args) => {
    const last = args.at(-1)!;
    if (args[2] === "shell" && args[3] === "test") return { exitCode: 1 };
    if (args.includes("pull")) {
      const isBase = args.some((argument) => argument.endsWith("/base.apk"));
      await writeFile(last, isBase ? baseApk : pulled);
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (args.includes("path") && args.includes("pm"))
      return {
        stdout: Buffer.from(
          apks
            .map(
              (apk) => `package:/data/app/example/${apk}
`,
            )
            .join(""),
        ),
        stderr: Buffer.alloc(0),
      };
    if (args.includes("bugreport")) {
      const staging = last;
      const archive = join(staging, "report.zip");
      await writeFile(archive, "pulled bytes");
      return {
        stdout: Buffer.from(`Bug report copied to ${archive}\n`),
        stderr: Buffer.alloc(0),
      };
    }
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  });
  const provider = new AdbProvider({ environment: { REA_ADB_PATH: binary } });
  onTestFinished(() => provider.close());
  return { root, provider };
};

const watchDigestHandle = (
  path: string,
  options: {
    readonly readFailure?: Error;
    readonly onClose?: () => void;
    readonly closeFails: boolean;
  },
) => {
  const nativeOpen = regularFile.openRegularFile;
  const nativeClose = OwnedFileHandle.prototype.close;
  let opened: FileHandle | undefined;
  let closeFails = options.closeFails;
  vi.spyOn(regularFile, "openRegularFile").mockImplementation(
    async (selected, openOptions) => {
      const descriptor = await nativeOpen(selected, openOptions);
      if (selected === path) {
        opened = descriptor.handle;
        if (options.readFailure !== undefined)
          vi.spyOn(opened, "read").mockRejectedValueOnce(options.readFailure);
      }
      return descriptor;
    },
  );
  vi.spyOn(OwnedFileHandle.prototype, "close").mockImplementation(
    async function (this: OwnedFileHandle) {
      if (this.handle === opened) {
        options.onClose?.();
        if (closeFails) throw new Error("digest close denied");
      }
      await nativeClose.call(this);
    },
  );
  const allowClose = () => {
    closeFails = false;
  };
  onTestFinished(allowClose);
  return { allowClose, isClosed: () => opened?.fd === -1 };
};

const digestCases = [
  {
    label: "single-file pull",
    retainedPath: (root: string) => join(root, "payload.bin"),
    request: (root: string) => ({
      operation: "pull_adb_file" as const,
      input: {
        serial: "device",
        device_path: "/sdcard/payload.bin",
        output_directory: root,
      },
    }),
    observed: (path: string, digest: object) => ({
      device_path: "/sdcard/payload.bin",
      local_path: path,
      ...digest,
    }),
  },
  {
    label: "package pull",
    retainedPath: (root: string) => join(root, "example", "split.apk"),
    request: (root: string) => ({
      operation: "pull_adb_package" as const,
      input: {
        serial: "device",
        package: "example",
        output_directory: root,
      },
    }),
    observed: (path: string, digest: object) => ({
      package_name: "example",
      coverage: "partial",
      artifacts:
        "sha256" in digest
          ? [
              {
                local_path: join(dirname(path), "base.apk"),
                ...digestOf(baseApk),
              },
              { local_path: path, ...digest },
            ]
          : [],
      failures: [
        { device_path: "/data/app/example/split.apk", stage: "digest" },
      ],
    }),
  },
  {
    label: "bugreport collection",
    retainedPath: (root: string) => join(root, "report.zip"),
    request: (root: string) => ({
      operation: "collect_adb_bugreport" as const,
      input: { serial: "device", output_directory: root },
    }),
    observed: (path: string, digest: object) => ({
      serial: "device",
      local_path: path,
      ...digest,
    }),
  },
] as const;

test.each(digestCases)(
  "preserves the linked hash cleanup error through $label",
  async ({ request, observed, retainedPath }) => {
    const f = await fixture();
    const path = retainedPath(f.root);
    const handle = watchDigestHandle(path, { closeFails: true });
    const result = await f.provider.execute(request(f.root));
    if (result.ok) throw new Error("expected hash descriptor cleanup failure");
    const returnedError = result.error;
    const originalCause = returnedError.cause;
    expect(returnedError.cleanupIncomplete).toBe(true);
    expect(returnedError.cleanupResources).toContain(
      `${path} (ADB digest handle)`,
    );
    expect(returnedError.diagnostics).toMatchObject({
      primary_error: {
        details: { operation: request(f.root).operation },
      },
    });
    expect(
      projectAnalysisError(returnedError).details?.partial_observation,
    ).toMatchObject({ result: observed(path, digested) });

    handle.allowClose();
    await f.provider.close();
    expect(returnedError.cleanupIncomplete).toBe(false);
    expect(returnedError.cause).toBe(originalCause);
    expect(Buffer.compare(await readFile(path), pulled)).toBe(0);
  },
);

const errorChainSome = (
  error: unknown,
  predicate: (error: unknown) => boolean,
): boolean => {
  if (predicate(error)) return true;
  if (!(error instanceof Error)) return false;
  return (
    errorChainSome(error.cause, predicate) ||
    (error instanceof AggregateError &&
      error.errors.some((child: unknown) => errorChainSome(child, predicate)))
  );
};

for (const closeFails of [false, true]) {
  test.each(digestCases)(
    `preserves a read failure through $label when close aborts (close fails: ${String(closeFails)})`,
    async ({ request, observed, retainedPath }) => {
      const f = await fixture(["split.apk"]);
      const path = retainedPath(f.root);
      const controller = new AbortController();
      const readFailure = Object.assign(
        new Error("injected physical digest read EIO"),
        { code: "EIO" },
      );
      const handle = watchDigestHandle(path, {
        readFailure,
        closeFails,
        onClose: () => controller.abort("cancelled after the physical failure"),
      });
      const result = await f.provider.execute(request(f.root), {
        signal: controller.signal,
      });
      if (result.ok) throw new Error("Expected digest read failure");
      expect(projectAnalysisError(result.error).code).not.toBe("cancelled");
      expect(
        errorChainSome(
          result.error,
          (cause) => cause instanceof AnalysisCancelledError,
        ),
      ).toBe(false);
      expect(
        errorChainSome(result.error, (cause) => cause === readFailure),
      ).toBe(true);
      expect(result.error.partialObservation).toMatchObject({
        result: observed(path, { digest_status: "unknown" }),
      });
      if (closeFails) expect(result.error.cleanupIncomplete).toBe(true);
      handle.allowClose();
      await f.provider.close();
      expect(handle.isClosed()).toBe(true);
      expect(result.error.cleanupIncomplete).toBe(false);
    },
  );

  test.each(digestCases)(
    `retains exact cancellation and completed digest through $label (close fails: ${String(closeFails)})`,
    async ({ request, observed, retainedPath }) => {
      const f = await fixture();
      const path = retainedPath(f.root);
      const controller = new AbortController();
      const reason = null;
      const handle = watchDigestHandle(path, {
        closeFails,
        onClose: () => controller.abort(reason),
      });
      const result = await f.provider.execute(request(f.root), {
        signal: controller.signal,
      });
      if (result.ok) throw new Error("Expected completion cancellation");
      expect(projectAnalysisError(result.error).code).toBe(
        closeFails ? "cleanup_incomplete" : "cancelled",
      );
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(reason);
      expect(result.error.partialObservation).toMatchObject({
        result: observed(path, digested),
      });
      expect(result.error.cleanupIncomplete).toBe(closeFails);
      expect(result.error.cleanupResources).toEqual(
        closeFails ? [`${path} (ADB digest handle)`] : [],
      );
      handle.allowClose();
      await f.provider.close();
      expect(handle.isClosed()).toBe(true);
      expect(result.error.cleanupIncomplete).toBe(false);
    },
  );
}
