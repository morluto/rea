import { createHash } from "node:crypto";
import {
  appendFile,
  open,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import {
  fileScopeKey,
  fileUrlScopeKey,
} from "../../../src/browser/CdpFileScope.js";
import { listBrowserTargetsInputSchema } from "../../../src/domain/browserObservation.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { captureWebScreenshotInputSchema } from "../../../src/domain/webScreenshot.js";
import {
  startFakeCdpBrowser,
  type FakeOptions,
} from "../../fixtures/fakeCdpBrowser.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

const pageFile = async (contents = "<h1>local</h1>") => {
  const directory = await createTestTempDirectory("rea-file-page-");
  const path = join(directory, "page.html");
  await writeFile(path, contents);
  return { path, url: pathToFileURL(path).href, directory };
};

const fakeWithFilePage = async (url: string, options: FakeOptions = {}) => {
  const browser = await startFakeCdpBrowser({
    electronFileUrl: url,
    ...options,
  });
  onTestFinished(() => browser.close());
  return browser;
};

const capture = async (
  endpoint: string,
  allowedFilePaths: readonly string[],
  options: Parameters<CdpBrowserProvider["captureScreenshot"]>[1] = {},
  provider = new CdpBrowserProvider(),
) =>
  await provider.captureScreenshot(
    captureWebScreenshotInputSchema.parse({
      cdp_endpoint: endpoint,
      target_id: "electron-page",
      allowed_file_paths: allowedFilePaths,
    }),
    options,
  );

const sameFile = async (
  handle: Pick<FileHandle, "stat">,
  expected: Pick<Stats, "dev" | "ino">,
): Promise<boolean> => {
  const actual = await handle.stat();
  return actual.dev === expected.dev && actual.ino === expected.ino;
};

const unrelatedFileIo = async (directory: string): Promise<void> => {
  const path = join(directory, "unrelated.txt");
  await writeFile(path, "unrelated");
  const handle = new OwnedFileHandle(await open(path));
  try {
    await handle.handle.read(Buffer.alloc(1), 0, 1, 0);
  } finally {
    await handle.close();
  }
};

describe("file: page scope keys", () => {
  it("names a host-less file URL by its path, ignoring query and fragment", () => {
    // The platform's own absolute path: a drive letter on Windows.
    const path = resolve("/tmp/a b.html");
    expect(fileUrlScopeKey(`${pathToFileURL(path).href}?x=1#top`)).toBe(
      fileScopeKey(path),
    );
    expect(fileUrlScopeKey("file://server/share/page.html")).toBeUndefined();
    expect(fileUrlScopeKey("file:///tmp/a%2Fb.html")).toBeUndefined();
    expect(fileUrlScopeKey("https://example.test/tmp/a.html")).toBeUndefined();
  });

  it("accepts only absolute, normalized paths", () => {
    for (const path of [
      "page.html",
      "/tmp/../tmp/page.html",
      "/tmp//page.html",
    ])
      expect(
        captureWebScreenshotInputSchema.safeParse({
          cdp_endpoint: "http://127.0.0.1:9222",
          target_id: "page",
          allowed_file_paths: [path],
        }).success,
        path,
      ).toBe(false);
  });
});

describe("file: page listing", () => {
  it("lists a file: page only when its exact path is allowed", async () => {
    const page = await pageFile();
    const browser = await fakeWithFilePage(page.url);
    const list = async (allowed: readonly string[]) => {
      const result = await new CdpBrowserProvider().listTargets(
        listBrowserTargetsInputSchema.parse({
          cdp_endpoint: browser.endpoint,
          allowed_file_paths: allowed,
        }),
      );
      if (!result.ok) throw result.error;
      return result.value;
    };
    const without = await list([]);
    expect(
      without.targets.some(({ target_id }) => target_id === "electron-page"),
    ).toBe(false);
    const other = await list([join(page.directory, "other.html")]);
    expect(other.excluded.unsupported_url).toBe(
      without.excluded.unsupported_url,
    );
    const allowed = await list([page.path]);
    expect(allowed.targets).toContainEqual(
      expect.objectContaining({
        target_id: "electron-page",
        url: page.url,
        origin: "file://",
      }),
    );
    expect(allowed.excluded.unsupported_url).toBe(
      without.excluded.unsupported_url - 1,
    );
    // HTTP(S) pages are still listed beside the allowed file.
    expect(allowed.targets).toContainEqual(
      expect.objectContaining({ target_id: "allowed-page" }),
    );
  });
});

describe("file: page screenshots", () => {
  it("refuses a file: page unless its path is allowed", async () => {
    const page = await pageFile();
    const browser = await fakeWithFilePage(page.url);
    for (const allowed of [[], [join(page.directory, "other.html")]]) {
      const result = await capture(browser.endpoint, allowed);
      expect(result.ok, JSON.stringify(allowed)).toBe(false);
      if (!result.ok)
        expect(projectAnalysisError(result.error).details).toMatchObject({
          reason: "target_not_allowed",
        });
    }
  });

  it("captures an allowed file: page and records its file digest", async () => {
    const contents = "<h1>local page</h1>";
    const page = await pageFile(contents);
    const browser = await fakeWithFilePage(page.url);
    const result = await capture(browser.endpoint, [page.path]);
    if (!result.ok) throw result.error;
    expect(result.value.target).toMatchObject({
      target_id: "electron-page",
      url: page.url,
      origin: "file://",
    });
    expect(result.value.document_file).toEqual({
      path: page.path,
      sha256: createHash("sha256").update(contents).digest("hex"),
      bytes: Buffer.byteLength(contents),
    });
    expect(result.value.limitations).toContain(
      "The page's file is hashed after capture; a change to the file between page load and hashing is not detected.",
    );
  });

  it("keeps the capture when the file cannot be read afterwards", async () => {
    const page = await pageFile();
    await rm(page.path);
    const browser = await fakeWithFilePage(page.url);
    const result = await capture(browser.endpoint, [page.path]);
    if (!result.ok) throw result.error;
    expect(result.value.document_file).toEqual({
      path: page.path,
      sha256: null,
      bytes: null,
    });
    expect(result.value.limitations).toContain(
      `REA could not read ${page.path} after capture, so the page's file has no digest.`,
    );
  });

  it.skipIf(process.platform === "win32")(
    "does not wait on a named pipe at the allowed path",
    async () => {
      const page = await pageFile();
      await rm(page.path);
      execFileSync("mkfifo", [page.path]);
      const browser = await fakeWithFilePage(page.url);
      const result = await capture(browser.endpoint, [page.path]);
      if (!result.ok) throw result.error;
      expect(result.value.document_file).toEqual({
        path: page.path,
        sha256: null,
        bytes: null,
      });
      expect(result.value.limitations).toContain(
        `${page.path} is not a regular file, so REA did not read it and the page's file has no digest.`,
      );
    },
  );

  it("keeps the finished capture when cancelled while hashing", async () => {
    const page = await pageFile();
    const browser = await fakeWithFilePage(page.url);
    const controller = new AbortController();
    const result = await capture(browser.endpoint, [page.path], {
      signal: controller.signal,
      progress: {
        report: async ({ terminal }) => {
          // The capture has finished; only hashing remains.
          if (terminal === true) controller.abort();
        },
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    // The finished screenshot is kept with the cancellation.
    expect(result.error.partialObservation).toMatchObject({
      target: { target_id: "electron-page", url: page.url },
      artifact: { media_type: "image/png" },
      document_file: { path: page.path, sha256: null, bytes: null },
      limitations: expect.arrayContaining([
        "Hashing the page's file stopped at cancellation after the capture finished, so the page's file has no digest.",
      ]),
    });
  });

  it("keeps a completed file digest when cancellation arrives during close", async () => {
    const contents = "<h1>completed local page</h1>";
    const page = await pageFile(contents);
    const browser = await fakeWithFilePage(page.url);
    const identity = await stat(page.path);
    const controller = new AbortController();
    const close = OwnedFileHandle.prototype.close;
    let injected = false;
    const closeSpy = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (!injected) {
          const current = await this.handle.stat();
          if (current.dev === identity.dev && current.ino === identity.ino) {
            injected = true;
            await close.call(this);
            controller.abort("cancelled during completed file close");
            return;
          }
        }
        await close.call(this);
      });
    const provider = new CdpBrowserProvider();
    try {
      const result = await capture(
        browser.endpoint,
        [page.path],
        { signal: controller.signal },
        provider,
      );
      expect(injected).toBe(true);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected cancellation after file close");
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.partialObservation).toMatchObject({
        artifact: { media_type: "image/png" },
        document_file: {
          path: page.path,
          sha256: createHash("sha256").update(contents).digest("hex"),
          bytes: Buffer.byteLength(contents),
        },
      });
      expect(
        (
          result.error.partialObservation as { limitations: readonly string[] }
        ).limitations.some((limitation) => limitation.includes("Closing ")),
      ).toBe(false);
    } finally {
      try {
        await provider.close();
      } finally {
        closeSpy.mockRestore();
      }
    }
  });

  it("leaves the digest out when the file grows while it is hashed", async () => {
    const page = await pageFile("<h1>before</h1>");
    const browser = await fakeWithFilePage(page.url);
    const probe = await open(page.path);
    const FileHandle = Object.getPrototypeOf(probe) as {
      read: (...args: unknown[]) => Promise<unknown>;
    };
    await probe.close();
    const identity = await stat(page.path);
    const read = FileHandle.read;
    let injected = false;
    const readSpy = vi
      .spyOn(FileHandle, "read")
      .mockImplementation(async function (this: FileHandle, ...args) {
        if (!injected && (await sameFile(this, identity))) {
          injected = true;
          await appendFile(page.path, "<p>after</p>");
        }
        return await read.apply(this, args);
      });
    onTestFinished(() => readSpy.mockRestore());
    await unrelatedFileIo(page.directory);
    expect(injected).toBe(false);
    const result = await capture(browser.endpoint, [page.path]);
    if (!result.ok) throw result.error;
    expect(result.value.document_file).toEqual({
      path: page.path,
      sha256: null,
      bytes: null,
    });
    expect(result.value.limitations).toContain(
      `${page.path} changed or was replaced while REA hashed it, so the page's file has no digest.`,
    );
  });

  it("keeps the digest and closes the file again at shutdown when its close fails", async () => {
    const contents = "<h1>local page</h1>";
    const page = await pageFile(contents);
    const browser = await fakeWithFilePage(page.url);
    const identity = await stat(page.path);
    const close = OwnedFileHandle.prototype.close;
    let calls = 0;
    const closeSpy = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (await sameFile(this.handle, identity)) {
          calls += 1;
          if (calls === 1) throw new Error("close failed");
        }
        await close.call(this);
      });
    onTestFinished(() => closeSpy.mockRestore());
    const provider = new CdpBrowserProvider();
    await unrelatedFileIo(page.directory);
    expect(calls).toBe(0);
    const result = await capture(browser.endpoint, [page.path], {}, provider);
    if (!result.ok) throw result.error;
    expect(result.value.document_file).toEqual({
      path: page.path,
      sha256: createHash("sha256").update(contents).digest("hex"),
      bytes: Buffer.byteLength(contents),
    });
    expect(result.value.limitations).toContain(
      `Closing ${page.path} failed after hashing; the browser provider keeps it and closes it again at shutdown.`,
    );
    expect(calls).toBe(1);
    await provider.close();
    expect(calls).toBe(2);
  });

  it("rejects navigation to a file that was not allowed", async () => {
    const page = await pageFile();
    const browser = await fakeWithFilePage(page.url, {
      navigateDuringScreenshotUrl: pathToFileURL(
        join(page.directory, "other.html"),
      ).href,
    });
    const result = await capture(browser.endpoint, [page.path]);
    expect(result.ok).toBe(false);
    if (!result.ok)
      // Leaving the allowed file is a scope refusal, as for an origin.
      expect(projectAnalysisError(result.error).details).toMatchObject({
        reason: "target_not_allowed",
      });
  });
});

it("drains an active file hash before retrying its failed close at shutdown", async () => {
  const page = await pageFile();
  const browser = await fakeWithFilePage(page.url);
  const probe = await open(page.path);
  const FileHandle = Object.getPrototypeOf(probe) as {
    read: (...args: unknown[]) => Promise<unknown>;
  };
  await probe.close();
  const identity = await stat(page.path);
  const reading = phaseGate();
  const read = FileHandle.read;
  let held = false;
  const readSpy = vi
    .spyOn(FileHandle, "read")
    .mockImplementation(async function (this: FileHandle, ...args) {
      if (!held && (await sameFile(this, identity))) {
        held = true;
        await reading.hold();
      }
      return await read.apply(this, args);
    });
  const close = OwnedFileHandle.prototype.close;
  let closeCalls = 0;
  const closeSpy = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      if (await sameFile(this.handle, identity)) {
        closeCalls += 1;
        if (closeCalls === 1) throw new Error("first file close failed");
      }
      await close.call(this);
    });
  const provider = new CdpBrowserProvider();
  await unrelatedFileIo(page.directory);
  expect(held).toBe(false);
  expect(closeCalls).toBe(0);
  const capturing = capture(browser.endpoint, [page.path], {}, provider);
  let closing: Promise<void> | undefined;
  try {
    await reading.reached(capturing, "page-file hash read");
    closing = provider.close();
    reading.release();
    const result = await capturing;
    if (!result.ok) throw result.error;
    await closing;
    expect(closeCalls).toBe(2);
    expect(result.value.limitations).toContain(
      "The file digest describes REA's local filesystem at this path. The browser may use a different filesystem; it does not prove which bytes the browser loaded.",
    );
  } finally {
    reading.release();
    await Promise.allSettled([
      capturing,
      ...(closing === undefined ? [] : [closing]),
    ]);
    try {
      await provider.close();
    } finally {
      readSpy.mockRestore();
      closeSpy.mockRestore();
    }
  }
});

it("retries retained page files before admitting another capture", async () => {
  const page = await pageFile();
  const browser = await fakeWithFilePage(page.url);
  const identity = await stat(page.path);
  const provider = new CdpBrowserProvider();
  const close = OwnedFileHandle.prototype.close;
  let selectedCloses = 0;
  let refuseClose = true;
  const spy = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      if (await sameFile(this.handle, identity)) {
        selectedCloses += 1;
        if (refuseClose) throw new Error("selected page close failed");
      }
      await close.call(this);
    });
  try {
    const first = await capture(browser.endpoint, [page.path], {}, provider);
    expect(first.ok).toBe(true);
    expect(selectedCloses).toBe(1);
    const commandsBefore = browser.commands.length;
    const refused = await capture(browser.endpoint, [page.path], {}, provider);
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("Expected retained-file admission refusal");
    expect(refused.error._tag).toBe("ProviderAdapterError");
    expect(refused.error.cleanupIncomplete).toBe(true);
    expect(browser.commands).toHaveLength(commandsBefore);
    expect(selectedCloses).toBe(2);
    refuseClose = false;
    const recovered = await capture(
      browser.endpoint,
      [page.path],
      {},
      provider,
    );
    expect(recovered.ok).toBe(true);
    // One retained close and one close for the newly admitted capture.
    expect(selectedCloses).toBe(4);
  } finally {
    refuseClose = false;
    try {
      await provider.close();
    } finally {
      spy.mockRestore();
    }
  }
});

it.each([false, true])(
  "keeps cancellation during retained file cleanup (retry fails: %s)",
  async (retryFails) => {
    const page = await pageFile();
    const browser = await fakeWithFilePage(page.url);
    const identity = await stat(page.path);
    const provider = new CdpBrowserProvider();
    const controller = new AbortController();
    const reason = new Error("cancel during retained page cleanup");
    const retry = phaseGate();
    const close = OwnedFileHandle.prototype.close;
    let closes = 0;
    let releaseCleanup = false;
    const spy = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (await sameFile(this.handle, identity)) {
          closes += 1;
          if (closes === 1) throw new Error("initial close failed");
          if (closes === 2) {
            await retry.hold();
            if (retryFails && !releaseCleanup)
              throw new Error("retry close failed");
          }
        }
        await close.call(this);
      });
    let pending: ReturnType<typeof capture> | undefined;
    try {
      const first = await capture(browser.endpoint, [page.path], {}, provider);
      expect(first.ok).toBe(true);
      const commandsBefore = browser.commands.length;
      pending = capture(
        browser.endpoint,
        [page.path],
        { signal: controller.signal },
        provider,
      );
      await retry.reached(pending, "retained page cleanup retry");
      controller.abort(reason);
      retry.release();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok)
        throw new Error("Expected cancellation or cleanup failure");
      expect(browser.commands).toHaveLength(commandsBefore);
      if (retryFails) {
        expect(result.error.cleanupIncomplete).toBe(true);
        expect(result.error.secondaryFailures).toContainEqual(
          expect.objectContaining({
            _tag: "AnalysisCancelledError",
            cause: reason,
          }),
        );
        releaseCleanup = true;
        await provider.close();
        expect(result.error.cleanupIncomplete).toBe(false);
      } else {
        expect(result.error).toMatchObject({
          _tag: "AnalysisCancelledError",
          cause: reason,
        });
      }
    } finally {
      releaseCleanup = true;
      retry.release();
      await pending?.catch(() => undefined);
      try {
        await provider.close();
      } finally {
        spy.mockRestore();
      }
    }
  },
);
