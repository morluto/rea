import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  resolveSessionTarget,
  validateResolvedSessionTarget,
} from "../../../src/application/binary/BinarySessionOpen.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { stagedPdbFileName } from "../../../src/application/PdbCompanionAdmission.js";
import { openBinaryInputSchema } from "../../../src/contracts/sessionLifecycleInputs.js";
import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import type { PdbCompanion } from "../../../src/domain/binaryTargetTypes.js";
import { stageGhidraPdbCompanion } from "../../../src/ghidra/GhidraPdbCompanion.js";
import { ghidraPePdbLimitations } from "../../../src/ghidra/GhidraPeProfile.js";
import {
  PDB_FIXTURE_IDENTITY,
  pdbFile,
} from "../../../src/native/pdb/Pdb.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const IMAGE_PDB = "C:\\build\\app.pdb";

const files = async (
  codeView: Parameters<typeof pe>[4],
  pdb: Buffer = pdbFile(),
) => {
  const root = await createTestTempDirectory("rea-pdb-companion-");
  const image = join(root, "app.exe");
  const pdbPath = join(root, "elsewhere.pdb");
  await writeFile(image, pe(0x8664, 64, 0x0022, false, codeView));
  await writeFile(pdbPath, pdb);
  return { root, image, pdbPath };
};

const matching = {
  guid: PDB_FIXTURE_IDENTITY.guid,
  age: PDB_FIXTURE_IDENTITY.age,
  pdbPath: IMAGE_PDB,
};

const resolve = async (image: string, pdbPath: string) => {
  const result = await parseBinaryTarget(image, { pdbPath });
  return result;
};

describe("pdb_path admission", () => {
  it("admits a PDB whose GUID and age equal the CodeView record", async () => {
    const { image, pdbPath } = await files(matching);
    const result = await resolve(image, pdbPath);
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      format: "pe",
      pdbCompanion: {
        sourcePath: pdbPath,
        guid: PDB_FIXTURE_IDENTITY.guid,
        age: PDB_FIXTURE_IDENTITY.age,
        stagedFileName: "app.pdb",
      },
    });
  });

  it("does not use a file name to establish identity", async () => {
    const { image, pdbPath } = await files({
      ...matching,
      guid: "11111111-2222-3333-4444-555555555555",
    });
    const result = await resolve(image, pdbPath);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      constraint: "debug_companion_rejected",
      diagnostics: { rejection: "identity_mismatch", differences: ["guid"] },
    });
  });

  it("refuses an age that differs", async () => {
    const { image, pdbPath } = await files({ ...matching, age: 9 });
    const result = await resolve(image, pdbPath);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({
        diagnostics: { differences: ["age"] },
      });
  });

  it("refuses an image with no CodeView record", async () => {
    const { image, pdbPath } = await files(undefined);
    const result = await resolve(image, pdbPath);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({
        diagnostics: { rejection: "no_codeview" },
      });
  });

  it("refuses an NB10 record, which has no GUID to verify", async () => {
    const { image, pdbPath } = await files({
      type: "NB10",
      age: 1,
      pdbPath: IMAGE_PDB,
    });
    const result = await resolve(image, pdbPath);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({
        diagnostics: { rejection: "codeview_without_guid" },
      });
  });

  it("refuses a file that is not a PDB", async () => {
    const { image, pdbPath } = await files(matching, Buffer.alloc(8192, 7));
    const result = await resolve(image, pdbPath);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({
        diagnostics: { rejection: "unreadable_pdb" },
      });
  });

  it("refuses a target that is not a PE image", async () => {
    const { root, pdbPath } = await files(matching);
    const elf = join(root, "program");
    await writeFile(elf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
    const result = await resolve(elf, pdbPath);
    expect(result.ok).toBe(false);
  });

  it("is refused together with an explicit format selection", () => {
    const parsed = openBinaryInputSchema.safeParse({
      path: "/tmp/app.exe",
      format: "raw-binary",
      architecture: "x86_64",
      entry_point: "0x0",
      base_address: "0x0",
      pdb_path: "/tmp/app.pdb",
    });
    expect(parsed.success).toBe(false);
  });

  it.each([
    ["C:\\build\\app.pdb", "app.pdb"],
    ["/home/u/app.pdb", "app.pdb"],
    ["app.pdb", "app.pdb"],
    ["dir\\", null],
    ["..", null],
  ])("stages %s as %s", (name, expected) => {
    expect(
      stagedPdbFileName({
        guid: "g",
        age: 1,
        pdbPath: name,
        pdbFileName: name,
      }),
    ).toBe(expected);
  });
});

const stagingFixture = async () => {
  const root = await createTestTempDirectory("rea-pdb-staging-");
  const bytes = pdbFile();
  const runtime = join(root, "private-runtime");
  await mkdir(runtime);
  const source = join(root, "caller.pdb");
  await writeFile(source, bytes);
  const companion: PdbCompanion = {
    sourcePath: source,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
    guid: PDB_FIXTURE_IDENTITY.guid,
    age: PDB_FIXTURE_IDENTITY.age,
    stagedFileName: "app.pdb",
  };
  return {
    bytes,
    runtime,
    source,
    companion,
    snapshot: join(runtime, "target-abc.exe"),
  };
};

describe("PDB staging", () => {
  it("copies the admitted bytes beside the private import", async () => {
    const { bytes, runtime, snapshot, companion } = await stagingFixture();
    const admission = await stageGhidraPdbCompanion(companion, snapshot);
    expect(admission).toEqual({
      pdb: {
        source_path: companion.sourcePath,
        sha256: companion.sha256,
        guid: companion.guid,
        age: companion.age,
        staged_file: join(runtime, "app.pdb"),
      },
    });
    expect((await readFile(join(runtime, "app.pdb"))).equals(bytes)).toBe(true);
    expect(await readdir(runtime)).toEqual(["app.pdb"]);
  });

  it("leaves the caller's file unchanged", async () => {
    const { bytes, source, snapshot, companion } = await stagingFixture();
    await stageGhidraPdbCompanion(companion, snapshot);
    expect((await readFile(source)).equals(bytes)).toBe(true);
  });

  it("refuses a PDB that changed after admission", async () => {
    const { source, snapshot, companion, bytes } = await stagingFixture();
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 0xff;
    await writeFile(source, changed);
    await expect(
      stageGhidraPdbCompanion(companion, snapshot),
    ).rejects.toMatchObject({ _tag: "AnalysisArtifactChangedError" });
  });

  it("refuses a PDB whose size changed after admission", async () => {
    const { source, snapshot, companion, bytes } = await stagingFixture();
    await writeFile(source, Buffer.concat([bytes, Buffer.alloc(4)]));
    await expect(stageGhidraPdbCompanion(companion, snapshot)).rejects.toThrow(
      /admitted size/u,
    );
  });
});

describe("PDB limitations", () => {
  const target = {
    kind: "executable",
    format: "pe",
    architecture: "x86_64",
    availableArchitectures: ["x86_64"],
    executableRole: "application",
    managed: false,
    path: "/tmp/app.exe",
    sha256: "a".repeat(64),
    codeView: {
      guid: PDB_FIXTURE_IDENTITY.guid,
      age: 1,
      pdbPath: IMAGE_PDB,
      pdbFileName: "app.pdb",
    },
  } as const;

  it("says the PDB was not admitted when none was selected", () => {
    expect(ghidraPePdbLimitations(target, undefined).join(" ")).toContain(
      "does not admit a caller-selected PDB companion",
    );
  });

  it("separates admission from symbols applied", () => {
    const text = ghidraPePdbLimitations(
      {
        ...target,
        pdbCompanion: {
          sourcePath: "/tmp/caller.pdb",
          sha256: "b".repeat(64),
          sizeBytes: 1,
          guid: PDB_FIXTURE_IDENTITY.guid,
          age: 1,
          stagedFileName: "app.pdb",
        },
      },
      undefined,
    ).join(" ");
    expect(text).toContain("admitted the caller-selected PDB");
    expect(text).toContain("not evidence that Ghidra applied");
    expect(text).not.toContain("does not admit");
  });
});

describe("pdb_path refusals", () => {
  const refusal = async (image: string, pdbPath: string, dsymPath?: string) => {
    const result = await parseBinaryTarget(image, {
      pdbPath,
      ...(dsymPath === undefined ? {} : { dsymPath }),
    });
    if (result.ok) throw new Error("Expected a refusal");
    return result.error;
  };

  it("returns a refusal for a pdb_path that is a directory", async () => {
    const { root, image } = await files(matching);
    expect(await refusal(image, root)).toMatchObject({
      constraint: "debug_companion_rejected",
      diagnostics: { rejection: "unreadable_pdb" },
    });
  });

  it("refuses pdb_path together with dsym_path", async () => {
    const { root, image, pdbPath } = await files(matching);
    expect(await refusal(image, pdbPath, root)).toMatchObject({
      diagnostics: { rejection: "conflicting_companions" },
    });
  });

  it("refuses a CodeView name that could replace a runtime entry", async () => {
    const { image, pdbPath } = await files({ ...matching, pdbPath: "project" });
    expect(await refusal(image, pdbPath)).toMatchObject({
      diagnostics: { rejection: "unusable_pdb_name" },
    });
  });
});

describe("reopening with a changed pdb_path", () => {
  it("resolves a provider again instead of reusing the current session", async () => {
    const { image, pdbPath } = await files(matching);
    const plain = await parseBinaryTarget(image);
    const selected = await parseBinaryTarget(image, { pdbPath });
    if (!plain.ok || !selected.ok) throw new Error("Expected both targets");
    let resolutions = 0;
    const input = {
      current: { target: plain.value },
      target: selected.value,
      options: {},
      router: {
        resolve: () => {
          resolutions += 1;
          return Promise.resolve({ ok: false, error: new Error("routed") });
        },
      },
      stagedSnapshotMismatch: () => undefined,
    } as unknown as Parameters<typeof resolveSessionTarget>[0];
    await resolveSessionTarget(input);
    expect(resolutions).toBe(1);
  });
});

describe("pdb_path provider routes", () => {
  const validate = async (providerId: string | undefined) => {
    const { image, pdbPath } = await files(matching);
    const target = await parseBinaryTarget(image, { pdbPath });
    if (!target.ok) throw new Error("Expected a target");
    return validateResolvedSessionTarget({
      current: undefined,
      target: target.value,
      options: {},
      route: {
        profile: null,
        capabilities: new Map(),
        binding:
          providerId === undefined ? null : { identity: { id: providerId } },
      },
      stagedSnapshotMismatch: () => undefined,
    } as unknown as Parameters<typeof validateResolvedSessionTarget>[0]);
  };

  it("accepts a route that applies the PDB", async () => {
    expect((await validate("ghidra")).ok).toBe(true);
  });

  it.each(["ida", undefined])(
    "refuses a route that would ignore the PDB: %s",
    async (providerId) => {
      expect(await validate(providerId)).toMatchObject({
        ok: false,
        error: {
          constraint: "debug_companion_rejected",
          diagnostics: { rejection: "provider_without_pdb_support" },
        },
      });
    },
  );
});
