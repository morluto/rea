import { createHash } from "node:crypto";
import {
  chmod,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { expectRemoved } from "../../tests/support/expectRemoved.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { ArtifactResourceScope } from "../resources/index.js";
import {
  intelHexSnapshotFailure,
  prepareGhidraIntelHexSnapshot,
} from "./GhidraIntelHexSnapshot.js";
import { GhidraSessionError } from "./GhidraSessionError.js";
import { projectSessionError } from "./GhidraSessionErrorProjection.js";

const controls = vi.hoisted(() => ({
  onOpen: undefined as
    | ((
        path: string,
        flags: string | number,
        handle: FileHandle,
      ) => Promise<void> | void)
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      try {
        await controls.onOpen?.(String(args[0]), args[1] ?? "r", handle);
        return handle;
      } catch (cause: unknown) {
        await handle.close();
        throw cause;
      }
    },
  };
});

afterEach(() => {
  controls.onOpen = undefined;
});

const carrier = [
  ":020000040800F2",
  ":0410000000BF00BF6E",
  ":0800000000200020011000089F",
  ":0400000508001001DE",
  ":00000001FF",
].join("\n");
const table = Buffer.from("0020002001100008", "hex");
const code = Buffer.from("00bf00bf", "hex");
const packed = Buffer.concat([table, code]);
const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

const fixture = async () => {
  const parent = await createTestTempDirectory("rea-ghidra-hex-");
  const runtimeRoot = await PrivateRuntimeRoot.create({ parent });
  const resources = new ArtifactResourceScope();
  onTestFinished(async () => {
    await resources.close();
    await runtimeRoot.close();
  });
  const sourcePath = join(parent, "fixture.hex");
  await writeFile(sourcePath, carrier);
  return {
    runtimeRoot,
    packedPath: join(runtimeRoot.path, "packed.bin"),
    input: {
      sourcePath,
      selection: { variant: "armv7-m" as const, vectorAddress: 0x0800_0000 },
      maximumPackedBytes: packed.length,
      resources,
    },
  };
};

const preflight = (input: Awaited<ReturnType<typeof fixture>>["input"]) =>
  prepareGhidraIntelHexSnapshot({
    ...input,
    kind: "preflight",
    expectedSourceSha256: digest(carrier),
  });

const admittedStage = async ({
  input,
  runtimeRoot,
}: Awaited<ReturnType<typeof fixture>>) => {
  const admitted = await preflight(input);
  if (!admitted.ok || admitted.value.kind !== "preflight")
    throw new Error("Expected the I32HEX fixture to pass preflight");
  return {
    ...input,
    runtimeRoot,
    kind: "stage" as const,
    expected: admitted.value.commitment,
  };
};

describe.skipIf(process.platform === "win32")(
  "private Intel HEX Ghidra snapshot",
  () => {
    it("preflights without writing and stages sparse bytes in address order", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      expect(await readdir(files.runtimeRoot.path)).toEqual([]);
      expect(request.expected).toEqual({
        sourceSha256: digest(carrier),
        packedSha256: digest(packed),
        program: {
          selection: files.input.selection,
          declaredStart: 0x0800_1001,
          initialStackPointer: 0x2000_2000,
          resetWord: 0x0800_1001,
          resetAddress: 0x0800_1000,
          decodedBytes: packed.length,
          regions: [
            {
              ordinal: 0,
              start: 0x0800_0000,
              length: table.length,
              sha256: digest(table),
              firstLine: 3,
              lastLine: 3,
              recordCount: 1,
            },
            {
              ordinal: 1,
              start: 0x0800_1000,
              length: code.length,
              sha256: digest(code),
              firstLine: 2,
              lastLine: 2,
              recordCount: 1,
            },
          ],
        },
      });
      await expect(prepareGhidraIntelHexSnapshot(request)).resolves.toEqual({
        ok: true,
        value: {
          kind: "staged",
          path: files.packedPath,
          packedOffsets: [0, table.length],
          commitment: request.expected,
        },
      });
      expect((await readFile(files.packedPath)).equals(packed)).toBe(true);
    });

    it("refuses an incomplete or malformed carrier at preflight", async () => {
      const { input } = await fixture();
      for (const { text, error } of [
        {
          text: carrier.split("\n").slice(0, -1).join("\n"),
          error: { kind: "program", cause: { kind: "incomplete" } },
        },
        {
          text: carrier.replace("00000001FF", "00000001FE"),
          error: { kind: "decode", cause: { kind: "malformed" } },
        },
      ]) {
        await writeFile(input.sourcePath, text);
        await expect(
          prepareGhidraIntelHexSnapshot({
            ...input,
            kind: "preflight",
            expectedSourceSha256: digest(text),
          }),
        ).resolves.toMatchObject({ ok: false, error });
      }
    });

    it("refuses changed carrier bytes even when their decoded regions match", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      const rewritten = carrier.replaceAll("\n", "\r\n");
      await writeFile(request.sourcePath, rewritten);
      await expect(prepareGhidraIntelHexSnapshot(request)).resolves.toEqual({
        ok: false,
        error: {
          kind: "source-changed",
          expectedSha256: digest(carrier),
          observedSha256: digest(rewritten),
        },
      });
      expect(await readdir(files.runtimeRoot.path)).toEqual([]);
    });

    it("refuses replacement of the selected pathname during the stable read", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      const replacement = request.sourcePath + ".new";
      await writeFile(replacement, carrier);
      controls.onOpen = async (path) => {
        if (path === request.sourcePath) await rename(replacement, path);
      };
      await expect(
        prepareGhidraIntelHexSnapshot(request),
      ).rejects.toMatchObject({
        _tag: "AnalysisArtifactChangedError",
        path: request.sourcePath,
        cause: { reason: "integrity", integrityCheck: "container-identity" },
      });
      expect(await readdir(files.runtimeRoot.path)).toEqual([]);
    });

    it.each([
      ["was removed", rm, "AnalysisArtifactChangedError"],
      [
        "became a link",
        async (path: string) => {
          await rename(path, `${path}.moved`);
          await symlink(`${path}.moved`, path);
        },
        "AnalysisArtifactChangedError",
      ],
    ] as const)(
      "reports that the file %s before staging",
      async (_what, change, _tag) => {
        const files = await fixture();
        const request = await admittedStage(files);
        await change(request.sourcePath);
        await expect(
          prepareGhidraIntelHexSnapshot(request),
        ).rejects.toMatchObject({ _tag, path: request.sourcePath });
        expect(await readdir(files.runtimeRoot.path)).toEqual([]);
      },
    );

    it.skipIf(process.getuid?.() === 0)(
      "reports a file that REA may no longer read",
      async () => {
        const files = await fixture();
        const request = await admittedStage(files);
        await chmod(request.sourcePath, 0);
        await expect(
          prepareGhidraIntelHexSnapshot(request),
        ).rejects.toMatchObject({
          _tag: "AnalysisAccessDeniedError",
          path: request.sourcePath,
        });
        expect(await readdir(files.runtimeRoot.path)).toEqual([]);
      },
    );

    it("checks the selected profile, ordered regions, and digests before output", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      const { expected } = request;
      const { program } = expected;
      const wrongDigest = "0".repeat(64);
      const changedSelection = {
        ...request.selection,
        variant: "armv7e-m" as const,
      };
      const changedRegions = [
        [...program.regions].reverse(),
        program.regions.map((region) => ({ ...region, sha256: wrongDigest })),
      ];
      const incompatible = [
        { ...request, selection: changedSelection },
        ...changedRegions.map((regions) => ({
          ...request,
          expected: { ...expected, program: { ...program, regions } },
        })),
      ];
      for (const refused of incompatible)
        await expect(
          prepareGhidraIntelHexSnapshot(refused),
        ).resolves.toMatchObject({
          ok: false,
          error: { kind: "plan-changed" },
        });
      await expect(
        prepareGhidraIntelHexSnapshot({
          ...request,
          expected: { ...expected, packedSha256: wrongDigest },
        }),
      ).resolves.toEqual({
        ok: false,
        error: {
          kind: "packed-commitment-changed",
          expectedSha256: wrongDigest,
          observedSha256: digest(packed),
        },
      });
      expect(await readdir(files.runtimeRoot.path)).toEqual([]);
    });

    it("checks the packed byte budget and requires a private root before output", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      await expect(
        prepareGhidraIntelHexSnapshot({
          ...request,
          maximumPackedBytes: packed.length - 1,
        }),
      ).resolves.toEqual({
        ok: false,
        error: {
          kind: "packed-size-limit",
          maximumBytes: packed.length - 1,
          requiredBytes: packed.length,
        },
      });
      await expect(
        prepareGhidraIntelHexSnapshot({
          ...request,
          runtimeRoot: { path: files.runtimeRoot.path } as PrivateRuntimeRoot,
        }),
      ).rejects.toThrow(TypeError);
      expect(await readdir(files.runtimeRoot.path)).toEqual([]);
    });

    it("refuses an existing partial stage without replacing it", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      const partial = packed.subarray(0, 1);
      await writeFile(files.packedPath, partial);
      await expect(prepareGhidraIntelHexSnapshot(request)).resolves.toEqual({
        ok: false,
        error: { kind: "stage-exists", path: files.packedPath },
      });
      expect((await readFile(files.packedPath)).equals(partial)).toBe(true);
    });

    it("retries descriptor cleanup after a stage runs out of space", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      const partial = packed.subarray(0, 1);
      const noSpace = Object.assign(new Error("Stage storage is full"), {
        code: "ENOSPC",
      });
      let descriptor: FileHandle | undefined;
      controls.onOpen = (path, flags, handle) => {
        if (path !== files.packedPath || flags !== "wx") return;
        descriptor = handle;
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
          await write(partial);
          throw noSpace;
        });
        vi.spyOn(handle, "close").mockRejectedValueOnce(
          new Error("Controlled stage descriptor close failure"),
        );
      };

      await expect(
        prepareGhidraIntelHexSnapshot(request),
      ).rejects.toMatchObject({
        reason: "io",
        cleanup: { resources: [files.packedPath] },
        fileCleanupFailure: {
          path: files.packedPath,
          outcome: { kind: "failed", cause: { code: "ENOSPC" } },
        },
      });
      expect(descriptor?.fd).toBeGreaterThanOrEqual(0);
      expect(request.resources.cleanupResources).toEqual([files.packedPath]);

      await request.resources.retryCleanup();
      expect(descriptor?.fd).toBe(-1);
      expect(request.resources.cleanupResources).toEqual([]);
      expect((await readFile(files.packedPath)).equals(partial)).toBe(true);
      await request.resources.close();
      await files.runtimeRoot.close();
      await expectRemoved(files.packedPath);
    });

    it("detects a short stage write on packed readback", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      const shortened = packed.subarray(1);
      controls.onOpen = (path, flags, handle) => {
        if (path !== files.packedPath || flags !== "wx") return;
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementationOnce(async (bytes) => {
          if (!(bytes instanceof Uint8Array))
            throw new TypeError("Expected packed stage bytes");
          await write(bytes.subarray(1));
        });
      };

      await expect(prepareGhidraIntelHexSnapshot(request)).resolves.toEqual({
        ok: false,
        error: {
          kind: "stage-mismatch",
          expectedBytes: packed.length,
          observedBytes: shortened.length,
          expectedSha256: digest(packed),
          observedSha256: digest(shortened),
        },
      });
      expect((await readFile(files.packedPath)).equals(shortened)).toBe(true);
    });

    it("reports both sides of a stage mismatch", () => {
      const refusal = {
        kind: "stage-mismatch",
        expectedBytes: 8,
        observedBytes: 7,
        expectedSha256: digest(packed),
        observedSha256: digest(packed.subarray(1)),
      } as const;
      const { kind, ...facts } = refusal;
      const projected = projectSessionError(
        "health",
        GhidraSessionError.create(
          "start",
          "Ghidra target snapshot failed admission",
          {},
          { cause: intelHexSnapshotFailure(refusal) },
        ),
        {
          backing: "decoded-regions",
          limits: { ghidraStartupTimeoutMs: 1_000 },
          programName: undefined,
          source: "fresh-import",
        },
      );
      expect(projected).toMatchObject({
        diagnostics: { reason: "intel_hex_snapshot", refusal: kind, ...facts },
        remediationAction: expect.stringContaining("TMPDIR"),
      });
    });

    it.each([
      [
        "same-length corruption",
        Buffer.concat([Buffer.of(0xff), packed.subarray(1)]),
      ],
      ["truncation", packed.subarray(0, packed.length - 1)],
    ])("refuses %s on packed readback", async (_label, changed) => {
      const files = await fixture();
      const request = await admittedStage(files);
      controls.onOpen = async (path, flags) => {
        if (path === files.packedPath && flags !== "wx")
          await writeFile(path, changed);
      };
      await expect(prepareGhidraIntelHexSnapshot(request)).resolves.toEqual({
        ok: false,
        error: {
          kind: "stage-mismatch",
          expectedBytes: packed.length,
          observedBytes: changed.length,
          expectedSha256: digest(packed),
          observedSha256: digest(changed),
        },
      });
    });

    it("cancels preflight during source open without starting a stage", async () => {
      const { input, runtimeRoot } = await fixture();
      const controller = new AbortController();
      const reason = new Error("Cancel the carrier read");
      controls.onOpen = (path) => {
        if (path === input.sourcePath) controller.abort(reason);
      };
      await expect(
        prepareGhidraIntelHexSnapshot({
          ...input,
          kind: "preflight",
          expectedSourceSha256: digest(carrier),
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
      });
      expect(input.resources.cleanupResources).toEqual([]);
      expect(await readdir(runtimeRoot.path)).toEqual([]);
    });

    it("retains a cancelled write under the private root until disposal", async () => {
      const files = await fixture();
      const request = await admittedStage(files);
      const controller = new AbortController();
      const reason = new Error("Cancel after creating the stage");
      controls.onOpen = (path, flags) => {
        if (path === files.packedPath && flags === "wx")
          controller.abort(reason);
      };
      await expect(
        prepareGhidraIntelHexSnapshot({
          ...request,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
      });
      expect(request.resources.cleanupResources).toEqual([]);
      expect((await readFile(files.packedPath)).length).toBe(0);
      await request.resources.close();
      await files.runtimeRoot.close();
      await expect(readdir(files.runtimeRoot.path)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it.each([false, true])(
      "honors cancellation during final close (close failure: %s)",
      async (failClose) => {
        const files = await fixture();
        const request = await admittedStage(files);
        const controller = new AbortController();
        const reason = new Error("Abort during packed readback close");
        let closeAttempts = 0;
        controls.onOpen = (path, flags, handle) => {
          if (path !== files.packedPath || flags === "wx") return;
          const close = handle.close.bind(handle);
          handle.close = async () => {
            closeAttempts += 1;
            controller.abort(reason);
            if (failClose && closeAttempts === 1)
              throw new Error("Controlled packed descriptor close failure");
            await close();
          };
        };
        await expect(
          prepareGhidraIntelHexSnapshot({
            ...request,
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({
          reason: "cancelled",
          cancellation: { reason },
          ...(failClose ? { cleanup: { resources: [files.packedPath] } } : {}),
        });
        expect(request.resources.cleanupResources).toEqual(
          failClose ? [files.packedPath] : [],
        );
        await request.resources.retryCleanup();
        expect(closeAttempts).toBe(failClose ? 2 : 1);
        expect(request.resources.cleanupResources).toEqual([]);
      },
    );
  },
);
