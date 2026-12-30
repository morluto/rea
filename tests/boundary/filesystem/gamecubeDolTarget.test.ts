import { createHash } from "node:crypto";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { DOL_HEADER_SIZE } from "../../../src/domain/gamecubeDol.js";
import { buildGamecubeDol } from "../../../src/domain/gamecubeDol.fixture.js";
import { interceptFileHandles } from "../../support/interceptFileHandles.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const admit = async (
  bytes: Buffer,
  loadSelection?: NonNullable<
    Parameters<typeof parseBinaryTarget>[1]
  >["loadSelection"],
  size = bytes.byteLength,
) => {
  const cwd = await createTestTempDirectory("rea-dol-target-");
  const path = join(cwd, "game.dol");
  await writeFile(path, bytes);
  await truncate(path, size);
  return parseBinaryTarget("game.dol", {
    cwd,
    ...(loadSelection === undefined ? {} : { loadSelection }),
  });
};

describe("gamecube-dol admission", () => {
  it("admits an explicitly selected DOL as big-endian 32-bit powerpc", async () => {
    const bytes = buildGamecubeDol();
    const target = await admit(bytes, { format: "gamecube-dol" });
    expect(target).toMatchObject({
      ok: true,
      value: {
        kind: "executable",
        format: "gamecube-dol",
        architecture: "powerpc",
        availableArchitectures: ["powerpc"],
        byteOrder: "big",
        bits: 32,
        entryPoint: "0x80003100",
        entryPointSource: "dol-header",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        dol: { entryPoint: 0x8000_3100, bssOverlaps: [] },
      },
    });
  });

  it("refuses a caller architecture that conflicts with the DOL header", async () => {
    expect(
      await admit(buildGamecubeDol(), {
        format: "gamecube-dol",
        architecture: "x86",
      }),
    ).toMatchObject({
      ok: false,
      error: {
        message: expect.stringContaining(
          "takes its architecture from the DOL header",
        ),
      },
    });
  });

  it("refuses a caller entry that conflicts with the DOL header entry", async () => {
    expect(
      await admit(buildGamecubeDol(), {
        format: "gamecube-dol",
        entryPoint: "0x80003104",
      }),
    ).toMatchObject({
      ok: false,
      error: {
        constraint: "load_selection_rejected",
        message: expect.stringContaining("conflicts with the DOL header entry"),
      },
    });
  });

  it("refuses a large selected file with an invalid header after reading only the header", async () => {
    const reads = interceptFileHandles("read", ({ args, run }) => run(...args));
    expect(
      await admit(
        Buffer.alloc(0x100),
        { format: "gamecube-dol" },
        64 * 1024 ** 2,
      ),
    ).toMatchObject({
      ok: false,
      error: {
        constraint: "file_format_rejected",
        message: expect.stringContaining(
          "gamecube-dol header rejected: DOL has no used text section",
        ),
      },
    });
    expect(
      reads.mock.calls.reduce((total, [, , length]) => total + length, 0),
    ).toBe(DOL_HEADER_SIZE);
  });

  it("never auto-detects a DOL without the caller's format selection", async () => {
    expect(await admit(buildGamecubeDol())).toMatchObject({
      ok: false,
      error: { reason: "unsupported binary format" },
    });
  });
});
