import { access, readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { createEvidence } from "../../domain/evidence.js";
import { REA_WORKFLOW_PROVIDER } from "../../domain/investigationProviders.js";
import {
  ArtifactReaderFailure,
  SafeOutputTree,
} from "../../resources/index.js";
import {
  RASTER_EXPORT_LIMITS,
  rasterExportCapacity,
  RasterExportPublication,
} from "./RasterExportPublication.js";
const observation = (result: { value: number }) =>
  createEvidence(
    { path: "/synthetic-source", format: "file", sha256: "0".repeat(64) },
    REA_WORKFLOW_PROVIDER,
    {
      operation: "export_structured_raster_resources",
      parameters: {},
      result,
      rawResult: null,
      confidence: "inferred",
      limitations: [],
      locations: [],
    },
  );
it("reports distinct resource and derived file ceilings", () => {
  expect(RASTER_EXPORT_LIMITS.output_files).toBe(
    RASTER_EXPORT_LIMITS.resource_outcomes * 2 + 2,
  );
  for (const ceiling of ["resource_outcomes", "output_files"] as const) {
    expect(rasterExportCapacity("capacity", ceiling)).toMatchObject({
      recovery: {
        retryable: false,
        fixedAllowance: {
          name: `Raster export ${ceiling}`,
          limit: RASTER_EXPORT_LIMITS[ceiling],
          unit: "items",
        },
      },
    });
  }
});
it("publishes exclusive verified files and preserves existing output", async () => {
  const root = await createTestTempDirectory("rea-publication-");
  const output = join(root, "output");
  const p = new RasterExportPublication();
  try {
    const result = await p.publish(
      output,
      async (w) => {
        const receipt = await w.write("a.raw", Buffer.from([1, 2, 3]));
        expect(receipt.bytesWritten).toBe(3);
        return { value: 1 };
      },
      observation,
    );
    expect(result).toEqual({ value: 1 });
    expect(
      (await readFile(join(output, "a.raw"))).equals(Buffer.from([1, 2, 3])),
    ).toBe(true);
    await expect(
      p.publish(output, async () => ({ value: 2 }), observation),
    ).rejects.toMatchObject({ userMessage: "Output root already exists" });
    expect(
      (await readFile(join(output, "a.raw"))).equals(Buffer.from([1, 2, 3])),
    ).toBe(true);
  } finally {
    await p.close();
  }
});
it("names the actual byte ceiling and rolls back earlier files", async () => {
  const root = await createTestTempDirectory("rea-publication-cap-");
  const output = join(root, "output");
  const p = new RasterExportPublication();
  try {
    await expect(
      p.publish(
        output,
        async (w) => {
          await w.write("first", Buffer.alloc(3));
          await w.write("second", Buffer.alloc(2));
          return { value: 1 };
        },
        observation,
        undefined,
        4,
      ),
    ).rejects.toMatchObject({
      limit: {
        parameter: "max_output_bytes",
        effective_value: 4,
        unit: "bytes",
      },
    });
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await p.close();
  }
});
it("retains failed rollback until close retries it", async () => {
  const root = await createTestTempDirectory("rea-publication-retry-");
  const output = join(root, "output");
  const p = new RasterExportPublication();
  const original = SafeOutputTree.prototype.rollback;
  let blocked = true;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "rollback")
    .mockImplementation(async function (this: SafeOutputTree) {
      if (blocked) throw Error("blocked cleanup");
      return original.call(this);
    });
  try {
    await expect(
      p.publish(
        output,
        async (w) => {
          await w.write("partial", Buffer.from([1]));
          throw Error("production failure");
        },
        observation,
      ),
    ).rejects.toMatchObject({ cleanupIncomplete: true });
    await access(output);
    await expect(p.close()).rejects.toThrow(
      /Artifact cleanup remains incomplete/u,
    );
    blocked = false;
    await p.close();
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    blocked = false;
    await p.close();
    spy.mockRestore();
  }
});
it("preserves committed receipt after late commit cleanup failure", async () => {
  const root = await createTestTempDirectory("rea-publication-commit-");
  const output = join(root, "output");
  const p = new RasterExportPublication();
  const original = SafeOutputTree.prototype.commit;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "commit")
    .mockImplementation(async function (this: SafeOutputTree, signal) {
      await original.call(this, signal);
      throw Error("late close failure");
    });
  try {
    expect(
      await p.publish(
        output,
        async (w) => {
          await w.write("kept", Buffer.from([8]));
          return { value: 8 };
        },
        observation,
      ),
    ).toEqual({ value: 8 });
    expect(
      (await readFile(join(output, "kept"))).equals(Buffer.from([8])),
    ).toBe(true);
  } finally {
    spy.mockRestore();
    await p.close();
  }
});
it("refuses an existing directory without modifying caller data", async () => {
  const root = await createTestTempDirectory("rea-publication-existing-");
  const output = join(root, "existing");
  await mkdir(output);
  await writeFile(join(output, "keep"), "original");
  const p = new RasterExportPublication();
  try {
    await expect(
      p.publish(output, async () => ({ value: 1 }), observation),
    ).rejects.toMatchObject({ userMessage: "Output root already exists" });
    expect(await readFile(join(output, "keep"), "utf8")).toBe("original");
  } finally {
    await p.close();
  }
});

it.each([false, true])(
  "clears a commit-owned cleanup error after rollback (retry=%s)",
  async (retry) => {
    const root = await createTestTempDirectory("rea-publication-commit-retry-");
    const output = join(root, "output");
    const p = new RasterExportPublication();
    const commitFailure = new ArtifactReaderFailure("io", "commit failed", {
      cleanup: { reason: "close failed", resources: [output] },
    });
    const commit = vi
      .spyOn(SafeOutputTree.prototype, "commit")
      .mockRejectedValueOnce(commitFailure);
    const retrySpy = vi.spyOn(SafeOutputTree.prototype, "rollback");
    if (retry) retrySpy.mockRejectedValueOnce(Error("rollback blocked"));
    try {
      const result = await p
        .publish(
          output,
          async (w) => {
            await w.write("partial", Buffer.from([1]));
            return { value: 1 };
          },
          observation,
        )
        .catch((error: unknown) => error);
      expect(result).toMatchObject({ cleanupIncomplete: retry });
      await p.close();
      expect(result).toMatchObject({ cleanupIncomplete: false });
      await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      commit.mockRestore();
      retrySpy.mockRestore();
      await p.close();
    }
  },
);

it("does not clear unrelated producer cleanup after rolling back the output", async () => {
  const root = await createTestTempDirectory("rea-publication-producer-");
  const output = join(root, "output");
  const p = new RasterExportPublication();
  const producerFailure = new ArtifactReaderFailure("io", "producer failed", {
    cleanup: { reason: "source close failed", resources: [output] },
  });
  try {
    await expect(
      p.publish(
        output,
        async (w) => {
          await w.write("partial", Buffer.from([1]));
          throw producerFailure;
        },
        observation,
      ),
    ).rejects.toMatchObject({ cleanupIncomplete: true });
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await p.close();
  }
});
