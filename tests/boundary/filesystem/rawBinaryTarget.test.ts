import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const admit = async (
  bytes: Buffer,
  options: Parameters<typeof parseBinaryTarget>[1],
  name = "fixture.bin",
) => {
  const cwd = await createTestTempDirectory("rea-raw-target-");
  const path = join(cwd, name);
  await writeFile(path, bytes);
  return { path, target: await parseBinaryTarget(path, { cwd, ...options }) };
};

describe("raw-binary admission", () => {
  it("preserves the requested raw path for Windows reparse admission", async () => {
    const directory = await createTestTempDirectory("rea-raw-linked-");
    const actual = join(directory, "actual");
    const linked = join(directory, "linked");
    await mkdir(actual);
    const bytes = Buffer.from("a90160", "hex");
    await writeFile(join(actual, "fixture.bin"), bytes);
    await symlink(
      actual,
      linked,
      process.platform === "win32" ? "junction" : "dir",
    );
    const requested = join(linked, "fixture.bin");
    const canonical = await realpath(requested);
    const target = await parseBinaryTarget("linked/fixture.bin", {
      cwd: directory,
      loadSelection: {
        format: "raw-binary",
        architecture: "6502",
        entryPoint: "0x8000",
      },
    });
    expect(target).toMatchObject({
      ok: true,
      value: {
        path: canonical,
        sourcePath: process.platform === "win32" ? requested : canonical,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        format: "raw-binary",
        architecture: "6502",
      },
    });
  });
  it("requires explicit architecture and entry even with a misleading suffix", async () => {
    const bytes = Buffer.from("1eff2fe1", "hex");
    const { path, target } = await admit(
      bytes,
      {
        hostArchitecture: "arm64",
        loadSelection: {
          format: "raw-binary",
          architecture: "arm",
          entryPoint: "0x08000000",
        },
      },
      "fixture.js",
    );
    expect(target).toMatchObject({
      ok: true,
      value: {
        path,
        format: "raw-binary",
        kind: "executable",
        architecture: "arm",
        availableArchitectures: ["arm"],
        rawLoad: {
          baseAddress: "0x8000000",
          entryPoint: "0x8000000",
          entrySource: { kind: "caller" },
        },
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    const detected = await parseBinaryTarget(path);
    expect(detected.ok && detected.value.format).not.toBe("raw-binary");
  });

  const x86 = {
    format: "raw-binary",
    architecture: "x86",
    entryPoint: "0x1000",
  } as const;

  it.each([
    [
      "a missing architecture",
      "c3",
      { loadSelection: { format: "raw-binary" } },
      "architecture",
    ],
    [
      "an architecture without format=raw-binary",
      "c3",
      { loadSelection: { architecture: "arm", entryPoint: "0x8000000" } },
      "format=raw-binary",
    ],
    ["an empty image", "", { loadSelection: x86 }, "at least one file byte"],
    [
      "a contradictory target kind",
      "c3",
      { targetKind: "database", loadSelection: x86 },
      "executable target kind",
    ],
  ] as const)("refuses %s", async (_name, hex, options, reason) => {
    const { target } = await admit(Buffer.from(hex, "hex"), {
      hostArchitecture: "x64",
      ...options,
    });
    expect(target).toMatchObject({
      ok: false,
      error: {
        _tag: "BinaryTargetError",
        reason: expect.stringContaining(reason),
      },
    });
  });
});

describe("M-profile raw-binary admission", () => {
  const image = () => {
    const bytes = Buffer.alloc(0x200);
    bytes.writeUInt32LE(0x20042000, 0x100);
    bytes.writeUInt32LE(0x100001f7, 0x104);
    return bytes;
  };

  it("reads Reset from the vector table in the file", async () => {
    const bytes = image();
    const { path, target } = await admit(bytes, {
      loadSelection: {
        format: "raw-binary",
        architecture: "arm",
        architectureVariant: "armv6-m",
        baseAddress: "0x10000000",
        vectorTableAddress: "0x10000100",
      },
    });
    expect(target).toMatchObject({
      ok: true,
      value: {
        format: "raw-binary",
        architecture: "arm",
        rawLoad: {
          baseAddress: "0x10000000",
          architectureVariant: "armv6-m",
          entryPoint: "0x100001f6",
          entryIsaMode: "thumb",
          entrySource: {
            kind: "vector-table",
            address: "0x10000100",
            resetVector: "0x100001f7",
            initialStackPointer: "0x20042000",
          },
        },
      },
    });
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  });

  it("refuses an odd entry and names its code address in the error details", async () => {
    const { target } = await admit(image(), {
      loadSelection: {
        format: "raw-binary",
        architecture: "arm",
        architectureVariant: "armv7-m",
        baseAddress: "0x10000000",
        entryPoint: "0x100001f7",
      },
    });
    if (target.ok) throw new Error("an odd Thumb entry was admitted");
    expect(projectAnalysisError(target.error)).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        constraint: "load_selection_rejected",
        diagnostics: {
          entry_point: "0x100001f7",
          code_address: "0x100001f6",
          isa_mode: "thumb",
          suggestion: expect.stringContaining("Omit entry_point"),
        },
      },
    });
  });

  it("refuses an even Reset word read from the file", async () => {
    const bytes = image();
    bytes.writeUInt32LE(0x100001f6, 0x104);
    const { target } = await admit(bytes, {
      loadSelection: {
        format: "raw-binary",
        architecture: "arm",
        architectureVariant: "armv8-m.main",
        baseAddress: "0x10000000",
        vectorTableAddress: "0x10000100",
      },
    });
    if (target.ok) throw new Error("an even Reset word was admitted");
    expect(projectAnalysisError(target.error)).toMatchObject({
      details: {
        constraint: "load_selection_rejected",
        diagnostics: { reset_vector: "0x100001f6" },
      },
    });
  });
});
