import { describe, expect, it, onTestFinished } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ok } from "../domain/result.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import { jsonObjectSchema } from "../domain/jsonValue.js";
import { parseConfig } from "../config/parseConfig.js";
import { fakeGhidraSessionInfo } from "../../tests/fixtures/fakeGhidraReplies.mjs";
import type {
  BinaryTarget,
  MipsElfMetadata,
} from "../domain/binaryTargetTypes.js";
import { silentLogger } from "../logger.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { HopperProvider } from "../hopper/HopperProvider.js";
import { hopperLoaderArgsForTarget } from "../hopper/HopperAnalysisProfile.js";
import { IdaProvider } from "../ida/IdaProvider.js";
import { GhidraHeadlessLauncher } from "./GhidraLauncher.js";
import { GhidraProvider } from "./GhidraProvider.js";
import {
  ghidraMipsAnalysisThreads,
  ghidraMipsElfImageBase,
  ghidraMipsMsaLimitations,
  ghidraMipsProfileMismatch,
  ghidraMipsProfileParameters,
} from "./GhidraMipsProfile.js";
import {
  ghidraProfileInstallationHost as host,
  simulatedInstallDirectory,
} from "./GhidraInstallation.fixture.js";
import type { GhidraClientOptions } from "./GhidraClientTypes.js";
import {
  GHIDRA_SESSION_CAPABILITIES,
  parseGhidraSessionInfo,
} from "./GhidraSessionValues.js";
import type { GhidraMipsSoftFloatReport } from "./GhidraMipsProfile.js";
import {
  existingGhidraAnalysisProfile,
  ghidraPinnedLanguage,
  ghidraProfileLanguageOverride,
  ghidraProfilePinnedLanguage,
} from "./GhidraAnalysisProfile.js";

const parsed = parseConfig({ GHIDRA_INSTALL_DIR: "/ghidra" });
if (!parsed.ok) throw parsed.error;
const config = parsed.value;

const MIPS_LANGUAGE_DEFINITIONS = `<?xml version="1.0" encoding="UTF-8"?>
<language_definitions>
  <language processor="MIPS" endian="little" size="32" variant="default"
            id="MIPS:LE:32:default">
    <compiler name="default" spec="mips32.cspec" id="default"/>
  </language>
  <language processor="MIPS" endian="little" size="32" variant="16e"
            id="MIPS:LE:32:16e">
    <compiler name="default" spec="mips32.cspec" id="default"/>
  </language>
</language_definitions>
`;

const installedMipsConfig = async (languageId = "MIPS:LE:32:16e") => {
  const installDir = await simulatedInstallDirectory("rea-ghidra-mips-");
  const languages = join(installDir, "Ghidra/Processors/MIPS/data/languages");
  await mkdir(languages, { recursive: true });
  await writeFile(join(languages, "mips.ldefs"), MIPS_LANGUAGE_DEFINITIONS);
  const installed = parseConfig({
    GHIDRA_INSTALL_DIR: installDir,
    REA_GHIDRA_LANGUAGE_ID: languageId,
  });
  if (!installed.ok) throw installed.error;
  return installed.value;
};

const target = (change: Partial<MipsElfMetadata> = {}): BinaryTarget => ({
  path: "/fixture.elf",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "elf",
  architecture: "mips",
  availableArchitectures: ["mips"],
  mips: {
    elfClass: 32,
    byteOrder: "little",
    type: 2,
    flags: 0x70001001,
    gnuAttributes: null,
    abiFlags: {
      version: 0,
      isaLevel: 32,
      isaRevision: 2,
      gprSize: 1,
      cpr1Size: 1,
      cpr2Size: 0,
      fpAbi: 5,
      isaExtension: 0,
      ases: 0,
      flags1: 0,
      flags2: 0,
    },
    ...change,
  },
});
const abi = (change: Partial<NonNullable<MipsElfMetadata["abiFlags"]>>) => {
  const base = target();
  if (base.kind !== "executable" || base.architecture !== "mips")
    throw new Error("expected a MIPS fixture target");
  const flags = base.mips.abiFlags;
  if (flags === undefined || flags === null)
    throw new Error("expected fixture ABI flags");
  return { abiFlags: { ...flags, ...change } };
};
const softFloat = abi({ cpr1Size: 0, fpAbi: 3 });

describe("bounded Ghidra MIPS admission", () => {
  it.each(["little", "big"] as const)(
    "resolves a declared-o32 MIPS32 firmware profile in %s endian",
    async (byteOrder) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const firmware = target({
        byteOrder,
        flags: 0x50001007,
        abiFlags: null,
      });
      expect(ghidra.inspectTargetSupport(firmware)).toMatchObject({
        status: "supported",
      });
      const result = await ghidra.resolveAnalysisProfile(firmware);
      if (!result.ok) throw result.error;
      expect(result.value.profile?.parameters).toMatchObject({
        mips_support_lane: "elf32-exec-o32-arch32-standard",
        language_id: `MIPS:${byteOrder === "little" ? "LE" : "BE"}:32:default`,
        mips_abi_basis: "declared-o32-header",
        mips_elf: {
          flags: 0x50001007,
          abi_flags: null,
        },
      });
    },
  );
  it.each([
    [{ flags: 0x1005, type: 1 }, "MIPS-I relocatable objects"],
    [{ flags: 0x10001005, type: 1 }, "MIPS-II relocatable objects"],
    [
      {
        flags: 0x10001005,
        type: 1,
        gnuAttributes: { fpAbi: 3, msa: null },
      },
      "MIPS-II relocatable objects",
    ],
    [
      { flags: 0x7, gnuAttributes: { fpAbi: 5, msa: null } },
      "needs MIPS-II or later",
    ],
    [
      { flags: 0x60001001, gnuAttributes: { fpAbi: 5, msa: null } },
      "ISA revision without verified GNU FPXX support",
    ],
    [{ flags: 0x50001807 }, "option bits 0x800"],
    [{ flags: 0x50001107 }, "option bits 0x100"],
    [{ flags: 0x50001047 }, "option bits 0x40"],
    [{ flags: 0x10001107 }, "option bits 0x100"],
    [{ flags: 0x50001027 }, "requires an explicit o32 ABI"],
    [{ type: 1 }, "requires a GNU soft-float attribute"],
    [{ type: 3 }, "complete dynamic relocation inspection"],
    [abi({ isaRevision: 2 }), "agree with the MIPS32 Release 1 ISA"],
    [abi({ isaRevision: 1, fpAbi: 2 }), "single-float"],
    [{ gnuAttributes: { fpAbi: 2, msa: null } }, "attribute value 2"],
    [
      { flags: 0x1007, gnuAttributes: { fpAbi: 5, msa: null } },
      "needs MIPS-II or later",
    ],
    [
      { flags: 0x1007, ...abi({ isaLevel: 1, isaRevision: 0, fpAbi: 5 }) },
      "needs MIPS-II or later",
    ],
    [
      {
        limitations: [
          { kind: "unexamined_declarations", message: "unread declarations" },
        ],
      },
      "inspection is incomplete",
    ],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "does not widen declared MIPS32 admission to %j",
    (change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const support = ghidra.inspectTargetSupport(
        target({ flags: 0x50001007, abiFlags: null, ...change }),
      );
      expect(support.status).toBe("unsupported");
      expect(JSON.stringify(support)).toContain(reason);
    },
  );
  it.each([
    [0x50001007, "confirmed absence"],
    [0x70001005, "confirmed absence"],
  ] as const)(
    "refuses an uninspected ABI flags record for ELF flags %i",
    (flags, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const uninspected = target({
        flags,
        gnuAttributes: { fpAbi: 1, msa: null },
      });
      if (
        uninspected.kind !== "executable" ||
        uninspected.architecture !== "mips"
      )
        throw new Error("expected a MIPS fixture target");
      const { abiFlags: _omitted, ...metadata } = uninspected.mips;
      const support = ghidra.inspectTargetSupport({
        ...uninspected,
        mips: metadata,
      });
      expect(support.status).toBe("unsupported");
      expect(JSON.stringify(support)).toContain(reason);
      expect(JSON.stringify(support)).not.toContain("record-bearing");
    },
  );
  it("binds a saved project's MIPS metadata without claiming a fresh-import lane", () => {
    const little = target();
    const big = target({ byteOrder: "big" });
    const profile = existingGhidraAnalysisProfile(
      little,
      { id: "ghidra", name: "Ghidra", version: "12.1.4" },
      { project_name: "fixture" },
    );
    expect(profile.parameters).not.toHaveProperty("mips_support_lane");
    const metadata = { rejection: "mips_elf_metadata_mismatch" };
    expect(
      ghidraMipsProfileMismatch(little, profile.parameters, true),
    ).toBeNull();
    expect(
      ghidraMipsProfileMismatch(big, profile.parameters, true),
    ).toMatchObject(metadata);
    expect(ghidraMipsProfileMismatch(little, {}, true)).toMatchObject(metadata);
    expect(
      ghidraMipsProfileMismatch(little, profile.parameters, false),
    ).toMatchObject({ rejection: "mips_lane_mismatch" });
  });
  it("binds endian and flags without widening Windows P0", async () => {
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    const little = target();
    const big = target({ byteOrder: "big" });
    expect(ghidra.inspectTargetSupport(little).status).toBe("supported");
    expect(ghidra.inspectTargetSupport(big).status).toBe("supported");
    const left = await ghidra.resolveAnalysisProfile(little);
    const right = await ghidra.resolveAnalysisProfile(big);
    if (!left.ok) throw left.error;
    if (!right.ok) throw right.error;
    expect(left.value.profile?.parameters.mips_elf).toEqual({
      elf_class: 32,
      byte_order: "little",
      type: 2,
      flags: 0x70001001,
      abi_flags: {
        version: 0,
        isa_level: 32,
        isa_revision: 2,
        gpr_size: 1,
        cpr1_size: 1,
        cpr2_size: 0,
        fp_abi: 5,
        isa_extension: 0,
        ases: 0,
        flags1: 0,
        flags2: 0,
      },
      gnu_attributes: null,
    });
    expect(left.value.profile?.digest).toEqual(expect.any(String));
    expect(right.value.profile?.digest).toEqual(expect.any(String));
    expect(left.value.profile?.digest).not.toBe(right.value.profile?.digest);
    const windows = new GhidraProvider(
      config,
      silentLogger,
      {},
      {
        ...host,
        platform: "win32",
      },
    );
    expect(windows.inspectTargetSupport(little).status).toBe("unsupported");
  });

  it.each([
    [{ elfClass: 64 }, "ELF32"],
    [{ type: 3 }, "complete dynamic relocation inspection"],
    [{ type: 0xffa0 }, "ET_EXEC and ET_REL"],
    [{ flags: 0x10a23001 }, "separate MIPS ABI flags"],
    [{ flags: 0x70001021 }, "o32"],
    [{ flags: 0x70000001 }, "o32"],
    [{ flags: 0x70002001 }, "o32"],
    [{ flags: 0x70003001 }, "o32"],
    [{ flags: 0x70004001 }, "o32"],
    [{ flags: 0x72001001 }, "ASE"],
    [{ flags: 0x74001001 }, "ASE"],
    [{ flags: 0x70911001 }, "Machine-specific"],
    [{ flags: 0x60001001 }, "other ISA revisions"],
    [{ flags: 0x90001001 }, "other ISA revisions"],
    [{ flags: 0x00001001 }, "agree with the MIPS-I ISA"],
    [{ flags: 0x10001001 }, "agree with the MIPS-II ISA"],
    [{ flags: 0x10000001, abiFlags: null }, "must declare the o32 ABI"],
    [{ flags: 0x70001201 }, "EF_MIPS_FP64"],
    [{ flags: 0x70001401 }, "EF_MIPS_NAN2008"],
    [
      { type: 1, abiFlags: null },
      "require an explicit, supported GNU floating-point ABI attribute",
    ],
    [abi({ cpr1Size: 0, fpAbi: 1 }), "soft-float without CPR1"],
    [abi({ cpr1Size: 1, fpAbi: 3 }), "soft-float without CPR1"],
    [abi({ cpr1Size: 1, fpAbi: 2 }), "single-float"],
    [abi({ cpr1Size: 1, fpAbi: 0 }), "unspecified"],
    [abi({ cpr1Size: 2, fpAbi: 6 }), "FP64"],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "refuses an unverified MIPS interpretation %j",
    async (change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const value = target(change);
      expect(ghidra.inspectTargetSupport(value)).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
      const resolved = await ghidra.resolveAnalysisProfile(value);
      expect(resolved).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisTargetFailureError",
          failure: { detail: expect.stringContaining(reason) },
        },
      });
    },
  );

  it("keeps MIPS out of unverified Hopper and IDA adapter lanes", () => {
    const hopper = new HopperProvider(config, silentLogger, {}, "linux");
    expect(hopper.inspectTargetSupport(target()).status).toBe("unsupported");
    expect(hopperLoaderArgsForTarget(target()).ok).toBe(false);
    const ida = new IdaProvider(config, {});
    expect(ida.inspectTargetSupport(target()).status).toBe("unsupported");
  });
});

describe("recordless legacy MIPS admission", () => {
  it.each([0x50000001, 0x00000001])(
    "keeps recordless relocatable objects off the inferred-o32 lane (%i)",
    async (flags) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const object = target({
        flags,
        abiFlags: null,
        type: 1,
      });
      expect(ghidra.inspectTargetSupport(object)).toMatchObject({
        status: "unsupported",
      });
      const resolved = await ghidra.resolveAnalysisProfile(object);
      expect(resolved).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisTargetFailureError",
          failure: { detail: expect.stringContaining("ET_EXEC") },
        },
      });
    },
  );

  it.each([
    [{ flags: 0x00000001 }, "elf32-exec-mips1-legacy-pinned"],
    [{ flags: 0x50000001 }, "elf32-exec-arch32-legacy-pinned"],
    [{ flags: 0x70000001 }, "elf32-exec-arch32-legacy-pinned"],
    [{ flags: 0x5000009f }, "elf32-exec-arch32-legacy-pinned"],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "admits a recordless legacy header (%j) with a pinned 32-bit language",
    async (change, lane) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const little = target({ ...change, abiFlags: null });
      const big = target({ ...change, abiFlags: null, byteOrder: "big" });
      expect(ghidra.inspectTargetSupport(little).status).toBe("supported");
      expect(ghidra.inspectTargetSupport(big).status).toBe("supported");
      const resolved = await ghidra.resolveAnalysisProfile(little);
      if (!resolved.ok) throw resolved.error;
      expect(resolved.value.profile?.parameters).toMatchObject({
        mips_support_lane: lane,
        mips_abi_basis: "inferred-o32-assumption",
        language_id: "MIPS:LE:32:default",
        compiler_spec_id: "default",
        language_selection: "provider-pinned",
      });
      const resolvedBig = await ghidra.resolveAnalysisProfile(big);
      if (!resolvedBig.ok) throw resolvedBig.error;
      expect(resolvedBig.value.profile?.parameters).toMatchObject({
        language_id: "MIPS:BE:32:default",
      });
    },
  );

  it("requires an inspected absence; a merely unobserved record stays refused", () => {
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    const withRecord = target({ flags: 0x50000001 }) as BinaryTarget & {
      mips: MipsElfMetadata;
    };
    const { abiFlags: _record, ...unobservedMips } = withRecord.mips;
    void _record;
    expect(
      ghidra.inspectTargetSupport({
        ...withRecord,
        mips: unobservedMips,
      } as BinaryTarget),
    ).toMatchObject({
      status: "unsupported",
      reason: expect.stringContaining("recordless legacy header"),
    });
  });

  it.each([
    [{ flags: 0x50000021 }, "n32"],
    [{ flags: 0x50000041 }, "EF_MIPS_ABI_ON32"],
    [{ flags: 0x50000101 }, "EF_MIPS_32BITMODE"],
    [{ flags: 0x00000201 }, "EF_MIPS_FP64"],
    [{ flags: 0x70000101 }, "EF_MIPS_32BITMODE"],
    [{ flags: 0x50000201 }, "EF_MIPS_FP64"],
    [{ flags: 0x50000401 }, "EF_MIPS_NAN2008"],
    [{ flags: 0x00000801 }, "unsupported e_flags bits (0x800)"],
    [{ flags: 0x50000801 }, "unsupported e_flags bits (0x800)"],
    [{ flags: 0x70000801 }, "unsupported e_flags bits (0x800)"],
    [
      {
        flags: 0x50000801,
        limitations: [
          {
            kind: "truncated_section_table",
            offset: 96,
            examined: 2,
            declared: 5,
            message:
              "MIPS section header table at file offset 96 extends beyond the captured file: examined 2 of 5 complete headers.",
          },
        ],
      },
      "unsupported e_flags bits (0x800)",
    ],
    [{ flags: 0x60000001 }, "other ISA revisions"],
    [
      {
        flags: 0x50000001,
        limitations: [
          {
            kind: "unexamined_declarations",
            message:
              "MIPS section header table at file offset 96 extends beyond the captured file: examined 2 of 5 complete headers. ABI declarations in unavailable headers remain unknown.",
          },
        ],
      },
      "complete ABI-record inspection",
    ],
    [
      {
        flags: 0x50000001,
        limitations: [
          {
            kind: "truncated_section_table",
            offset: 96,
            examined: 2,
            declared: 5,
            message:
              "MIPS section header table at file offset 96 extends beyond the captured file: examined 2 of 5 complete headers. ABI declarations in unavailable headers remain unknown.",
          },
          {
            kind: "unexamined_declarations",
            message:
              "MIPS ABI record at file offset 4096 extends beyond the captured file",
          },
        ],
      },
      "complete ABI-record inspection",
    ],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "keeps refusing unverified recordless variants %j",
    async (change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const executable = target({ ...change, abiFlags: null });
      expect(ghidra.inspectTargetSupport(executable)).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
      expect(await ghidra.resolveAnalysisProfile(executable)).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisTargetFailureError",
          failure: { detail: expect.stringContaining(reason) },
        },
      });
    },
  );

  it("admits a recordless legacy MIPS32 ET_EXEC whose only limitation is a truncated section table and propagates it to session limitations", async () => {
    const limitation = {
      kind: "truncated_section_table" as const,
      offset: 96,
      examined: 2,
      declared: 5,
      message:
        "MIPS section header table at file offset 96 extends beyond the captured file: examined 2 of 5 complete headers. ABI declarations in unavailable headers remain unknown.",
    };
    const carved = target({
      flags: 0x50000001,
      abiFlags: null,
      limitations: [limitation],
    });
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(ghidra.inspectTargetSupport(carved).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(carved);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters).toMatchObject({
      mips_support_lane: "elf32-exec-arch32-legacy-pinned",
      mips_abi_basis: "inferred-o32-assumption",
      language_id: "MIPS:LE:32:default",
      mips_elf: {
        abi_flags_limitations: [limitation],
      },
    });
    const { client } = await session(carved, undefined);
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toContain(limitation.message);
  });

  it.each([
    ["declared-ABI ET_EXEC", { flags: 0x70001001 }, "inspection is incomplete"],
    [
      "recordless ET_REL",
      { flags: 0x50000001, type: 1, abiFlags: null },
      "ET_EXEC firmware images only",
    ],
    ["PSP Allegrex", { flags: 0x10a23001 }, "inspection is incomplete"],
  ] as const)(
    "keeps %s fail-closed when the section header table is truncated",
    (_label, change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const value = target({
        ...change,
        limitations: [
          {
            kind: "truncated_section_table",
            offset: 96,
            examined: 2,
            declared: 5,
            message:
              "MIPS section header table at file offset 96 extends beyond the captured file: examined 2 of 5 complete headers.",
          },
        ],
      });
      expect(ghidra.inspectTargetSupport(value)).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
    },
  );

  it("a caller-selected language wins over the provider pin", () => {
    const parameters = ghidraMipsProfileParameters(
      target({ flags: 0x50000001, abiFlags: null }),
      { languageId: "MIPS:LE:32:default", compilerSpecId: "default" },
    );
    expect(parameters.language_selection).toBeUndefined();
    expect(parameters.language_id).toBeUndefined();
    expect(parameters).toMatchObject({
      mips_support_lane: "elf32-exec-arch32-legacy-pinned",
    });
  });

  it("reports the MIPS-I decoder assumption as a session limitation", async () => {
    const { client } = await session(
      target({ flags: 0x00000001, abiFlags: null }),
      undefined,
    );
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("declares the MIPS-I ISA"),
        expect.stringContaining("generic 32-bit MIPS language"),
        expect.stringContaining("loads take effect one instruction late"),
      ]),
    );
  });

  it("reads the pinned import language back only from pinned profiles", () => {
    const pinned = ghidraMipsProfileParameters(
      target({ flags: 0x50000001, abiFlags: null }),
    );
    expect(ghidraProfilePinnedLanguage(pinned)).toEqual({
      languageId: "MIPS:LE:32:default",
      compilerSpecId: "default",
    });
    const standard = ghidraMipsProfileParameters(target());
    expect(ghidraProfilePinnedLanguage(standard)).toBeUndefined();
  });
});

describe("caller-selected MIPS-I language", () => {
  it("reports the selected language instead of the provider pin", async () => {
    const mips1 = target({ flags: 0x00000001, abiFlags: null });
    const { profile, client } = await session(
      mips1,
      undefined,
      mips1,
      await installedMipsConfig(),
    );
    expect(profile.parameters).toMatchObject({
      mips_support_lane: "elf32-exec-mips1-legacy-pinned",
      language_id: "MIPS:LE:32:16e",
      language_selection: "configured",
    });
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    const limitations = health.value.limitations.join("\n");
    expect(limitations).toContain("caller-selected MIPS:LE:32:16e");
    expect(limitations).not.toContain(
      "REA pins the generic 32-bit MIPS language",
    );
  });
});

const rejects = (rejection: string) => ({
  ok: false,
  error: { diagnostics: { rejection } },
});
const report: GhidraMipsSoftFloatReport = {
  policy: "o32-soft-float-prototype-v1",
  functions: 5,
  definitions: 1,
};
const session = async (
  value: BinaryTarget,
  reported: GhidraMipsSoftFloatReport | undefined,
  profileFor: BinaryTarget = value,
  sessionConfig: typeof config = config,
  onStart?: (options: GhidraClientOptions) => void,
) => {
  const counts = { starts: 0, calls: 0, closes: 0 };
  const ghidra = new GhidraProvider(
    sessionConfig,
    silentLogger,
    {},
    host,
    (options) => ({
      start: () => {
        counts.starts++;
        onStart?.(options);
        return Promise.resolve(
          ok({
            name: "REA Ghidra bridge" as const,
            run_id: "11111111-1111-4111-8111-111111111111",
            profile_digest: "a".repeat(64),
            provider: { id: "ghidra" as const, version: "12.1.4" },
            read_only: false,
            analysis_complete: true,
            analysis_timed_out: false,
            capabilities: [...GHIDRA_SESSION_CAPABILITIES],
            target: {
              name: "fixture.elf",
              language_id: "MIPS:LE:32:default",
              compiler_spec_id: "default",
              image_base: "0x0",
              default_address_space: "ram",
              sha256: "a".repeat(64),
            },
            ...(reported === undefined
              ? {}
              : { mips_soft_float_storage: reported }),
          }),
        );
      },
      callTool: () => {
        counts.calls++;
        return Promise.resolve(ok(null));
      },
      close: () => {
        counts.closes++;
        return Promise.resolve(ok(null));
      },
    }),
  );
  const resolved = await ghidra.resolveAnalysisProfile(profileFor);
  if (!resolved.ok || resolved.value.profile === null)
    throw new Error("expected a MIPS profile");
  const client = ghidra.createClient(value, resolved.value.profile);
  onTestFinished(async () => {
    try {
      await client.close();
    } finally {
      await ghidra.closeOwnedResources();
    }
  });
  return { counts, profile: resolved.value.profile, client };
};

describe("repeatable MIPS analysis", () => {
  const configured = (environment: Record<string, string>) => {
    const parsedConfig = parseConfig({
      GHIDRA_INSTALL_DIR: "/ghidra",
      ...environment,
    });
    if (!parsedConfig.ok) throw parsedConfig.error;
    return parsedConfig.value;
  };
  const maxThreads = (count: number) =>
    configured({
      REA_GHIDRA_ANALYZER_OPTIONS: JSON.stringify({
        "MIPS Constant Reference Analyzer": { "Max Threads": count },
      }),
    });
  const threadsFor = async (value: BinaryTarget, selected = config) => {
    const resolved = await new GhidraProvider(
      selected,
      silentLogger,
      {},
      host,
    ).resolveAnalysisProfile(value);
    if (!resolved.ok) throw resolved.error;
    return resolved.value.profile?.parameters.analysis_threads;
  };

  it.each([
    ["ABI-flagged MIPS32r2", target()],
    ["big-endian", target({ byteOrder: "big" })],
    ["declared-o32 MIPS32", target({ flags: 0x50001007, abiFlags: null })],
    ["recordless MIPS-I", target({ flags: 0x5, abiFlags: null })],
    ["shared MIPS32", library()],
  ])("commits one analysis thread for %s", async (_label, value) => {
    expect(await threadsFor(value)).toBe(1);
  });

  it.each([
    [4, undefined],
    [1, 1],
    [0, 1],
  ])(
    "keeps the limit unless the caller asks for more threads: %s",
    async (count, threads) => {
      expect(await threadsFor(target(), maxThreads(count))).toBe(threads);
    },
  );

  const x86 = { ...target(), architecture: "x86" } as BinaryTarget;
  it.each([
    ["detected MIPS", target(), "auto-from-header", "linux", 1],
    ["PSP", target(), "Allegrex:LE:32:default", "linux", 1],
    ["x86 read as MIPS", x86, "MIPS:LE:32:default", "darwin", 1],
    ["MIPS read as x86", target(), "x86:LE:32:default", "linux", undefined],
    ["detected x86", x86, "auto-from-header", "linux", undefined],
    ["Ghidra's Windows script", x86, "MIPS:LE:32:default", "win32", undefined],
  ] as const)(
    "follows the imported processor for %s",
    (_label, value, languageId, platform, threads) => {
      expect(ghidraMipsAnalysisThreads(value, { platform, languageId })).toBe(
        threads,
      );
    },
  );

  it("accepts any reported count from a session without a commitment", () => {
    const identity = {
      runId: "11111111-1111-4111-8111-111111111111",
      profileDigest: "a".repeat(64),
      targetSha256: "b".repeat(64),
      providerVersion: "12.2",
    };
    const reply = jsonObjectSchema.parse(
      fakeGhidraSessionInfo({
        ...identity,
        transport: "unix-socket",
        timedOut: false,
      }),
    );
    expect(
      parseGhidraSessionInfo({ ...reply, analysis_threads: 0 }, identity).ok,
    ).toBe(true);
  });

  it("leaves a saved project's analysis and thread count alone", async () => {
    const root = await createTestTempDirectory("rea-mips-project-");
    await mkdir(join(root, "selected.rep"));
    await writeFile(join(root, "selected.gpr"), "marker");
    const launched: unknown[] = [];
    const { profile, client } = await session(
      target(),
      undefined,
      target(),
      configured({ REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") }),
      ({ expectedAnalysisThreads }) => launched.push(expectedAnalysisThreads),
    );
    expect(profile.parameters).toMatchObject({
      import_mode: "existing-project-private-copy",
    });
    expect(profile.parameters).not.toHaveProperty("analysis_threads");
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(launched).toEqual([undefined]);
  });

  it("hands the committed count to the launcher and the handshake", async () => {
    const launched: unknown[] = [];
    const { client } = await session(
      target(),
      undefined,
      target(),
      config,
      ({ launcher, expectedAnalysisThreads }) => {
        if (!(launcher instanceof GhidraHeadlessLauncher))
          throw new Error("Expected the Ghidra launcher");
        launched.push([
          launcher.options.analysisThreads,
          expectedAnalysisThreads,
        ]);
      },
    );
    expect((await client.execute("health", {})).ok).toBe(true);
    expect(launched).toEqual([[1, 1]]);
  });

  it.each([undefined, 2])(
    "refuses a profile that records %s threads before launch",
    async (threads) => {
      const { profile } = await session(target(), undefined);
      const { analysis_threads: _, ...parameters } = profile.parameters;
      let starts = 0;
      const provider = new GhidraProvider(
        config,
        silentLogger,
        {},
        host,
        () => {
          starts += 1;
          throw new Error("unexpected launch");
        },
      );
      const client = provider.createClient(
        target(),
        createAnalysisProfile(profile.provider, {
          ...parameters,
          ...(threads === undefined ? {} : { analysis_threads: threads }),
        }),
      );
      expect(await client.execute("health", {})).toMatchObject(
        rejects("mips_analysis_threads_mismatch"),
      );
      expect(starts).toBe(0);
      await client.close();
    },
  );
});

describe("MIPS16 shared-image profile", () => {
  const shared = (change: Partial<MipsElfMetadata> = {}) =>
    target({
      type: 3,
      flags: 0x74001005,
      abiFlags: null,
      sharedLoad: {
        status: "complete",
        relocationCount: 14,
        relocationTypes: [0, 3],
        symbolRelativeCount: 0,
        loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
        prelinkBase: null,
      },
      ...change,
    });
  it.each(["little", "big"] as const)(
    "pins a generic 32-bit %s language and retains the source ABI uncertainty",
    async (byteOrder) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const value = shared({ byteOrder });
      expect(ghidra.inspectTargetSupport(value).status).toBe("supported");
      const resolved = await ghidra.resolveAnalysisProfile(value);
      if (!resolved.ok || resolved.value.profile === null)
        throw new Error("expected shared profile");
      const parameters = resolved.value.profile.parameters;
      expect(parameters).toMatchObject({
        language_id: `MIPS:${byteOrder === "little" ? "LE" : "BE"}:32:default`,
        compiler_spec_id: "default",
        language_selection: "provider-pinned",
        mips_support_lane: "elf32-dyn-o32-arch32r2-mips16-local-rel32",
        mips_elf: { abi_flags: null },
      });
      expect(ghidraProfileLanguageOverride(parameters)).toEqual({
        languageId: parameters.language_id,
        compilerSpecId: "default",
      });
    },
  );
  it("retains shared-image and unknown floating-point limitations on the session", async () => {
    const { client } = await session(shared(), undefined);
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("External GOT bindings"),
        expect.stringContaining("does not establish the floating-point ABI"),
      ]),
    );
  });
  it("continues to admit a declared FPXX record only when its MIPS16 ASE agrees", () => {
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(
      ghidra.inspectTargetSupport(shared(abi({ ases: 0x400 }))).status,
    ).toBe("supported");
    expect(ghidra.inspectTargetSupport(shared(abi({ ases: 0 })))).toMatchObject(
      {
        status: "unsupported",
        reason: expect.stringContaining("ISA extension or ASE"),
      },
    );
  });
  it.each([
    [{ flags: 0x74001045 }, "EF_MIPS_ABI_ON32"],
    [
      {
        limitations: [
          {
            kind: "unexamined_declarations",
            message: "Unexamined section declarations",
          },
        ],
      },
      "Unexamined section declarations",
    ],
    [
      {
        sharedLoad: {
          status: "complete",
          relocationCount: 1,
          relocationTypes: [3],
          symbolRelativeCount: 1,
          loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
          prelinkBase: null,
        },
      },
      "Symbol-bearing R_MIPS_REL32",
    ],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "refuses incomplete or unverified source declarations %j",
    (change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      expect(ghidra.inspectTargetSupport(shared(change))).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
    },
  );
  it.each(["sharedLoad", "abiFlags", "gnuAttributes"] as const)(
    "refuses an uninspected %s declaration",
    (declaration) => {
      const value = shared();
      if (value.kind !== "executable" || value.architecture !== "mips")
        throw new Error("expected MIPS target");
      const facts = { ...value.mips };
      delete facts[declaration];
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      expect(
        ghidra.inspectTargetSupport({ ...value, mips: facts }),
      ).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(
          {
            abiFlags: "record has not been inspected",
            gnuAttributes: "GNU MIPS ABI attribute inspection is unavailable",
            sharedLoad: "have not been inspected",
          }[declaration],
        ),
      });
    },
  );
  it("rejects a caller-selected global MIPS16 processor without replacing the request", async () => {
    const parsed = parseConfig({
      GHIDRA_INSTALL_DIR: "/ghidra",
      REA_GHIDRA_LANGUAGE_ID: "MIPS:LE:32:16e",
    });
    if (!parsed.ok) throw parsed.error;
    const ghidra = new GhidraProvider(parsed.value, silentLogger, {}, host);
    const resolved = await ghidra.resolveAnalysisProfile(shared());
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error.message).toContain(
        "requested override has not been changed",
      );
      expect(resolved.error).toMatchObject({
        _tag: "ConfigurationError",
        settings: [{ setting: "REA_GHIDRA_LANGUAGE_ID" }],
      });
    }
  });
});

const library = (change: Partial<MipsElfMetadata> = {}) =>
  target({
    type: 3,
    flags: 0x70001007,
    ...abi({ fpAbi: 1, flags1: 1 }),
    sharedLoad: {
      status: "complete",
      relocationCount: 314,
      relocationTypes: [0, 3, 38],
      symbolRelativeCount: 120,
      loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
      prelinkBase: null,
    },
    ...change,
  });

describe("MIPS32 shared-image link base", () => {
  it.each([
    [[{ headerIndex: 19, virtualAddress: 0x10000 }], "10000"],
    [
      [
        { headerIndex: 3, virtualAddress: 0x30000 },
        { headerIndex: 19, virtualAddress: 0x20000 },
        { headerIndex: 20, virtualAddress: 0x10000 },
      ],
      "20000",
    ],
    [[{ headerIndex: 20, virtualAddress: 0x10000 }], "0"],
    [[], "0"],
  ])(
    "applies Ghidra's first-20-program-headers rule to the recorded loads %j",
    (loadAddresses, base) => {
      expect(
        ghidraMipsElfImageBase(
          library({
            sharedLoad: {
              status: "complete",
              relocationCount: 1,
              relocationTypes: [3],
              symbolRelativeCount: 0,
              loadAddresses,
              prelinkBase: null,
            },
          }),
        ),
      ).toBe(base);
    },
  );
  it("commits the ELF link base only for this lane and refuses a different one", async () => {
    const highBase = library({
      sharedLoad: {
        status: "complete",
        relocationCount: 2,
        relocationTypes: [0, 3],
        symbolRelativeCount: 1,
        loadAddresses: [{ headerIndex: 0, virtualAddress: 0x2aaa0000 }],
        prelinkBase: null,
      },
    });
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    for (const [value, offset] of [
      [library(), "0x0"],
      [highBase, "0x2aaa0000"],
    ] as const) {
      const resolved = await ghidra.resolveAnalysisProfile(value);
      if (!resolved.ok || resolved.value.profile === null)
        throw new Error("expected shared profile");
      expect(resolved.value.profile.parameters.elf_image_base).toEqual({
        offset,
        selection: "elf-link-base",
      });
    }
    const mips16 = await ghidra.resolveAnalysisProfile(
      target({
        type: 3,
        flags: 0x74001005,
        abiFlags: null,
        sharedLoad: {
          status: "complete",
          relocationCount: 1,
          relocationTypes: [3],
          symbolRelativeCount: 0,
          loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
          prelinkBase: null,
        },
      }),
    );
    if (!mips16.ok) throw mips16.error;
    expect(mips16.value.profile?.parameters).not.toHaveProperty(
      "elf_image_base",
    );
    const { counts, client } = await session(highBase, undefined, library());
    expect(await client.execute("health", {})).toMatchObject(
      rejects("mips_image_base_mismatch"),
    );
    expect(counts.starts).toBe(0);
  });
  it("keeps link-base imports out of stock checkpoint mode", async () => {
    const checkpoints = new GhidraProvider(
      {
        ...config,
        ghidraCheckpointDirectory: join(
          await simulatedInstallDirectory("rea-ghidra-mips-checkpoints-"),
          "checkpoints",
        ),
      },
      silentLogger,
      {},
      host,
    );
    try {
      expect(await checkpoints.resolveAnalysisProfile(library())).toMatchObject(
        {
          ok: false,
          error: {
            _tag: "ConfigurationError",
            settings: [{ setting: "REA_GHIDRA_CHECKPOINT_DIR" }],
          },
        },
      );
      const executable = await checkpoints.resolveAnalysisProfile(target());
      if (!executable.ok) throw executable.error;
      expect(executable.value.profile?.parameters).toHaveProperty(
        "owned_checkpoint",
      );
    } finally {
      await checkpoints.closeOwnedResources();
    }
  });
});

describe("MIPS32 shared-image profile", () => {
  it("admits a PIC library with symbol-bearing REL32 under its own lane", async () => {
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(ghidra.inspectTargetSupport(library()).status).toBe("supported");
    const resolved = await ghidra.resolveAnalysisProfile(library());
    if (!resolved.ok || resolved.value.profile === null)
      throw new Error("expected shared profile");
    expect(resolved.value.profile.parameters).toMatchObject({
      mips_support_lane: "elf32-dyn-o32-arch32r2-standard",
      language_id: "auto-from-header",
      mips_elf: {
        type: 3,
        shared_load: { status: "complete", relocation_types: [0, 3, 38] },
      },
    });
  });
  it("admits a library carrying both an interpreter and a SONAME without admitting PIE", async () => {
    const sharedLoad = {
      status: "complete",
      declaresSoname: true,
      relocationCount: 0,
      relocationTypes: [],
      symbolRelativeCount: 0,
      loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
      prelinkBase: null,
    } as const;
    const value = library({ hasInterpreter: true, sharedLoad });
    const { profile, client } = await session(value, undefined);
    expect(profile.parameters.mips_elf).toMatchObject({
      has_interpreter: true,
      shared_load: { declares_soname: true },
    });
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toContainEqual(
      expect.stringContaining("both PT_INTERP and DT_SONAME"),
    );
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(
      ghidra.inspectTargetSupport(
        library({
          hasInterpreter: true,
          sharedLoad: { ...sharedLoad, relocationTypes: [2] },
        }),
      ),
    ).toMatchObject({
      status: "unsupported",
      reason: expect.stringContaining("dynamic relocation types"),
    });
  });

  it("reports GOT and TLS limitations only when TLS slots are declared", async () => {
    const withTls = await session(library(), undefined);
    const health = await withTls.client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("External GOT bindings"),
        expect.stringContaining("Ghidra fills local and global GOT entries"),
        expect.stringContaining("TLS relocations"),
      ]),
    );
    const withoutTls = await session(
      library({
        sharedLoad: {
          status: "complete",
          relocationCount: 2,
          relocationTypes: [0, 3],
          symbolRelativeCount: 1,
          loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
          prelinkBase: null,
        },
      }),
      undefined,
    );
    const plain = await withoutTls.client.execute("health", {});
    if (!plain.ok) throw plain.error;
    expect(plain.value.limitations.join(" ")).not.toContain("TLS relocations");
  });
  it.each([
    [
      { sharedLoad: { status: "unavailable", reason: "no PT_DYNAMIC" } },
      "no PT_DYNAMIC",
    ],
    [
      {
        sharedLoad: {
          status: "complete",
          relocationCount: 1,
          relocationTypes: [3, 5],
          symbolRelativeCount: 0,
          loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
          prelinkBase: null,
        },
      },
      "other dynamic relocation types",
    ],
    [
      {
        sharedLoad: {
          status: "complete",
          relocationCount: 1,
          relocationTypes: [3],
          symbolRelativeCount: 0,
          loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
          prelinkBase: 0x40000000,
        },
      },
      "prelink trailer",
    ],
    [{ hasInterpreter: true }, "position-independent executables"],
    [
      {
        sharedLoad: {
          status: "complete",
          declaresPie: true,
          declaresSoname: true,
          relocationCount: 0,
          relocationTypes: [],
          symbolRelativeCount: 0,
          loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
          prelinkBase: null,
        },
      },
      "position-independent executables",
    ],
    [{ flags: 0x72001007 }, "ET_EXEC and ET_REL"],
    [{ flags: 0x74001007 & ~0x20000000 }, "MIPS32 Release 2 header"],
    [{ flags: 0x50001007 }, "agree with the MIPS32 Release 1 ISA"],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "refuses %j",
    (change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      expect(ghidra.inspectTargetSupport(library(change))).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
    },
  );
});

describe("o32 MIPS ELF with a GNU FP declaration and no ABI flags record", () => {
  it.each([
    [2, 0x00001007, 3, "big", "elf32-exec-o32-arch1-standard"],
    [3, 0x00001007, 3, "big", "elf32-dyn-o32-arch1-standard"],
    [2, 0x10001005, 1, "little", "elf32-exec-o32-arch2-standard"],
    [3, 0x10001007, 5, "little", "elf32-dyn-o32-arch2-standard"],
    [2, 0x50001005, 3, "little", "elf32-exec-o32-arch32-standard"],
    [3, 0x50001007, 1, "big", "elf32-dyn-o32-arch32-standard"],
    [2, 0x70001005, 1, "little", "elf32-exec-o32-arch32r2-standard"],
    [2, 0x70001001, 5, "big", "elf32-exec-o32-arch32r2-standard"],
    [3, 0x70001007, 3, "little", "elf32-dyn-o32-arch32r2-standard"],
    [1, 0x70001001, 1, "big", "elf32-rel-o32-arch32r2-standard"],
    [1, 0x50001001, 3, "little", "elf32-rel-o32-arch32-standard"],
    [1, 0x50001007, 3, "big", "elf32-rel-o32-arch32-standard"],
  ] as const)(
    "commits metadata and storage for ELF type %i, flags %i, FP ABI %i, %s endian",
    async (type, flags, fpAbi, byteOrder, lane) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const metadata = {
        type,
        flags,
        byteOrder,
        abiFlags: null,
        gnuAttributes: { fpAbi, msa: null },
      };
      const binary = type === 3 ? library(metadata) : target(metadata);
      expect(ghidra.inspectTargetSupport(binary).status).toBe("supported");
      const { profile, client } = await session(
        binary,
        fpAbi === 3 ? report : undefined,
      );
      expect(profile.parameters).toMatchObject({
        language_id: `MIPS:${byteOrder === "little" ? "LE" : "BE"}:32:default`,
        compiler_spec_id: "default",
        mips_support_lane: lane,
        mips_abi_basis: "declared-o32-header",
        mips_fp_abi_basis: "gnu-attribute",
        mips_elf: { abi_flags: null, gnu_attributes: { fp_abi: fpAbi } },
      });
      expect(profile.parameters.mips_soft_float_storage).toBe(
        fpAbi === 3 ? "o32-soft-float-prototype-v1" : undefined,
      );
      const health = await client.execute("health", {});
      if (!health.ok) throw health.error;
      expect(health.value.limitations).toContainEqual(
        expect.stringContaining(
          "GNU attribute supplies the floating-point ABI",
        ),
      );
      expect(health.value.limitations).toContainEqual(
        expect.stringContaining(
          lane.includes("arch32r2")
            ? "the exact ISA revision is unknown"
            : `The ELF header declares the ${
                lane.includes("arch32-")
                  ? "MIPS32 Release 1"
                  : lane.includes("arch2-")
                    ? "MIPS-II"
                    : "MIPS-I"
              } encoding`,
        ),
      );
      expect(
        health.value.limitations.some((line) =>
          line.includes("FPXX attribute permits either"),
        ),
      ).toBe(fpAbi === 5);
      expect(
        ghidraMipsProfileMismatch(
          binary,
          { ...profile.parameters, mips_fp_abi_basis: undefined },
          false,
        ),
      ).toMatchObject({ rejection: "mips_lane_mismatch" });
    },
  );

  it.each([
    [2, 0x10001007, null, "elf32-exec-o32-arch2-standard", "MIPS-II"],
    [3, 0x10001007, null, "elf32-dyn-o32-arch2-standard", "MIPS-II"],
    [2, 0x00001007, 0, "elf32-exec-o32-arch1-standard", "MIPS-I"],
    [2, 0x50001007, null, "elf32-exec-o32-arch32-standard", null],
    [2, 0x70001005, null, "elf32-exec-o32-arch32r2-standard", null],
    [3, 0x70001007, 0, "elf32-dyn-o32-arch32r2-standard", null],
  ] as const)(
    "admits ELF type %i with flags %i whose floating-point ABI is undeclared (%s)",
    async (type, flags, fpAbi, lane, earlierIsa) => {
      const metadata = {
        type,
        flags,
        abiFlags: null,
        gnuAttributes: fpAbi === null ? null : { fpAbi, msa: null },
      };
      const binary = type === 3 ? library(metadata) : target(metadata);
      const { profile, client } = await session(binary, undefined);
      expect(profile.parameters).toMatchObject({
        language_id: "MIPS:LE:32:default",
        compiler_spec_id: "default",
        mips_support_lane: lane,
        mips_abi_basis: "declared-o32-header",
      });
      expect(profile.parameters).not.toHaveProperty("mips_fp_abi_basis");
      expect(profile.parameters).not.toHaveProperty("mips_soft_float_storage");
      const health = await client.execute("health", {});
      if (!health.ok) throw health.error;
      const limitations = health.value.limitations.join(" ");
      expect(limitations).toContain(
        "says how the program passes floating-point values",
      );
      expect(limitations.includes("the exact ISA revision is unknown")).toBe(
        lane.includes("arch32r2"),
      );
      expect(limitations.includes("ISA. REA pins the generic")).toBe(
        earlierIsa !== null,
      );
      if (earlierIsa !== null)
        expect(limitations).toContain(`declares the ${earlierIsa} ISA`);
      expect(
        limitations.includes("loads take effect one instruction late"),
      ).toBe(earlierIsa === "MIPS-I");
    },
  );

  it.each([
    [0x00001007, { isaLevel: 1, isaRevision: 0, fpAbi: 1 }, "arch1"],
    [0x10001007, { isaLevel: 2, isaRevision: 0 }, "arch2"],
    [0x50001007, { isaRevision: 1 }, "arch32"],
    [0x50001007, { isaRevision: 1, cpr1Size: 0, fpAbi: 3 }, "arch32"],
  ] as const)(
    "pins the language for flags %i with an ABI flags record that agrees",
    async (flags, record, isa) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const resolved = await ghidra.resolveAnalysisProfile(
        target({ flags, ...abi(record) }),
      );
      if (!resolved.ok) throw resolved.error;
      expect(resolved.value.profile?.parameters).toMatchObject({
        language_id: "MIPS:LE:32:default",
        mips_support_lane: `elf32-exec-o32-${isa}-standard`,
      });
      expect(resolved.value.profile?.parameters).not.toHaveProperty(
        "mips_abi_basis",
      );
    },
  );

  it.each<[string, Partial<MipsElfMetadata>]>([
    [
      "a Release 2 file with only a GNU declaration",
      { abiFlags: null, gnuAttributes: { fpAbi: 5, msa: null } },
    ],
    [
      "a MIPS-II file with an ABI flags record",
      { flags: 0x10001007, ...abi({ isaLevel: 2, isaRevision: 0 }) },
    ],
    [
      "a MIPS16 shared library",
      {
        type: 3,
        flags: 0x74001005,
        ...abi({ ases: 0x400 }),
        sharedLoad: {
          status: "complete",
          relocationCount: 0,
          relocationTypes: [],
          symbolRelativeCount: 0,
          loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
          prelinkBase: null,
        },
      },
    ],
  ])(
    "requires the default compiler and one analysis thread in the handshake with a matching language-only override for %s",
    async (_name, change) => {
      const languageId = "MIPS:LE:32:default";
      const binary = target(change);
      const launchOptions: GhidraClientOptions[] = [];
      const { profile, client } = await session(
        binary,
        undefined,
        binary,
        await installedMipsConfig(languageId),
        (options) => launchOptions.push(options),
      );
      const health = await client.execute("health", {});
      if (!health.ok) throw health.error;
      const [options] = launchOptions;
      if (options === undefined) throw new Error("expected session startup");
      const identity = {
        runId: "11111111-1111-4111-8111-111111111111",
        profileDigest: options.profileDigest,
        targetSha256: options.targetSha256,
        providerVersion: options.providerVersion,
      };
      const observed = jsonObjectSchema.parse(
        fakeGhidraSessionInfo({
          ...identity,
          transport: "unix-socket",
          timedOut: false,
        }),
      );
      const commitment = { ...options, ...identity };
      const reply = {
        ...observed,
        analysis_threads: 1,
        target: {
          ...jsonObjectSchema.parse(observed.target),
          language_id: languageId,
          compiler_spec_id: "default",
        },
      };
      for (const mismatch of [
        { target: { ...reply.target, compiler_spec_id: "other" } },
        { analysis_threads: 2 },
      ])
        expect(
          parseGhidraSessionInfo({ ...reply, ...mismatch }, commitment),
        ).toMatchObject({ ok: false, error: { code: "handshake_identity" } });
      expect(parseGhidraSessionInfo(reply, commitment).ok).toBe(true);
      expect(profile.parameters).toMatchObject({
        language_id: languageId,
        language_selection: "configured",
        compiler_spec_id: "default",
      });
    },
  );

  it("combines GNU float admission with the shared-library interpreter and SONAME rule", async () => {
    const binary = library({
      hasInterpreter: true,
      abiFlags: null,
      gnuAttributes: { fpAbi: 1, msa: null },
      sharedLoad: {
        status: "complete",
        declaresSoname: true,
        relocationCount: 0,
        relocationTypes: [],
        symbolRelativeCount: 0,
        loadAddresses: [{ headerIndex: 0, virtualAddress: 0 }],
        prelinkBase: null,
      },
    });
    const { profile, client } = await session(binary, undefined);
    expect(profile.parameters).toMatchObject({
      mips_support_lane: "elf32-dyn-o32-arch32r2-standard",
      mips_fp_abi_basis: "gnu-attribute",
      mips_elf: {
        abi_flags: null,
        has_interpreter: true,
        shared_load: { declares_soname: true },
      },
    });
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toContainEqual(
      expect.stringContaining("both PT_INTERP and DT_SONAME"),
    );
  });

  it.each<[string, Partial<MipsElfMetadata>, string]>([
    [
      "recordless hard-float executable",
      { abiFlags: null, gnuAttributes: { fpAbi: 1, msa: 1 } },
      "declares the 128-bit MSA vector ABI",
    ],
    [
      "recordless FPXX executable",
      { abiFlags: null, gnuAttributes: { fpAbi: 5, msa: 1 } },
      "declares the 128-bit MSA vector ABI",
    ],
    [
      "ABI flags record declaring the MSA ASE",
      {
        ...abi({ ases: 0x200 }),
        gnuAttributes: { fpAbi: 5, msa: 1 },
      },
      "declares the 128-bit MSA vector ABI",
    ],
    [
      "ABI flags record with the MSA ASE but no GNU MSA tag",
      { ...abi({ ases: 0x200 }), gnuAttributes: { fpAbi: 5, msa: null } },
      "declares the MSA instruction-set extension, but no GNU MSA attribute declares how vector values are passed",
    ],
    [
      "ABI flags record with the MSA ASE and an ANY GNU MSA tag",
      { ...abi({ ases: 0x200 }), gnuAttributes: { fpAbi: 5, msa: 0 } },
      "declares the MSA instruction-set extension, but no GNU MSA attribute declares how vector values are passed",
    ],
    [
      "GNU MSA tag without the MSA ASE in the ABI flags record",
      { gnuAttributes: { fpAbi: 5, msa: 1 } },
      "declares the 128-bit MSA vector ABI",
    ],
  ])(
    "admits the 128-bit MSA declaration of a %s",
    (_label, change, limitation) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      const binary = target({ flags: 0x70001005, ...change });
      expect(ghidra.inspectTargetSupport(binary)).toMatchObject({
        status: "supported",
      });
      expect(ghidraMipsMsaLimitations(binary)).toEqual([
        expect.stringContaining(limitation),
      ]);
      if (!limitation.includes("128-bit"))
        expect(ghidraMipsMsaLimitations(binary)[0]).not.toContain(
          "128-bit MSA vector ABI",
        );
    },
  );

  it.each<[string, Partial<MipsElfMetadata>, string]>([
    [
      "recordless soft-float",
      { abiFlags: null, gnuAttributes: { fpAbi: 3, msa: 1 } },
      "contradicts the soft-float declaration",
    ],
    [
      "soft-float ABI flags record",
      { ...softFloat, gnuAttributes: { fpAbi: 3, msa: 1 } },
      "contradicts the soft-float declaration",
    ],
    [
      "soft-float record declaring the MSA ASE",
      { ...abi({ cpr1Size: 0, fpAbi: 3, ases: 0x200 }) },
      "MSA ASE together with soft-float",
    ],
    [
      "unknown MSA value",
      { abiFlags: null, gnuAttributes: { fpAbi: 1, msa: 2 } },
      "MSA ABI attribute value 2 is unknown",
    ],
  ])("refuses the MSA declaration of a %s", (_label, change, reason) => {
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(
      ghidra.inspectTargetSupport(target({ flags: 0x70001005, ...change })),
    ).toMatchObject({
      status: "unsupported",
      reason: expect.stringContaining(reason),
    });
  });

  it.each([
    [
      { gnuAttributes: { fpAbi: 6, msa: null } },
      "attribute value 6 is unsupported",
    ],
    [{ gnuAttributes: { fpAbi: 1, msa: 2 } }, "MSA ABI attribute value 2"],
    [{ flags: 0x70001045 }, "option bits 0x40"],
    [{ flags: 0x70001105 }, "option bits 0x100"],
    [
      { flags: 0x70001805, gnuAttributes: { fpAbi: 3, msa: null } },
      "option bits 0x800",
    ],
    [{ flags: 0x70001205 }, "EF_MIPS_FP64"],
    [{ flags: 0x70001405 }, "EF_MIPS_NAN2008"],
    [{ flags: 0x74001005 }, "outside this standard-instruction"],
    [
      {
        limitations: [
          { kind: "unexamined_declarations", message: "unread declarations" },
        ],
      },
      "inspection is incomplete",
    ],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "refuses incomplete or unverified declarations %j",
    (change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      expect(
        ghidra.inspectTargetSupport(
          target({
            flags: 0x70001005,
            abiFlags: null,
            gnuAttributes: { fpAbi: 1, msa: null },
            ...change,
          }),
        ),
      ).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
    },
  );

  it.each([
    [{ gnuAttributes: null }, "requires a GNU soft-float attribute"],
    [
      { gnuAttributes: { fpAbi: 1, msa: null } },
      "requires a GNU soft-float attribute",
    ],
    [
      { gnuAttributes: { fpAbi: 5, msa: null } },
      "requires a GNU soft-float attribute",
    ],
    [{ gnuAttributes: { fpAbi: 3, msa: 1 } }, "GNU MIPS MSA"],
    [abi({ isaRevision: 1, cpr1Size: 0, fpAbi: 3 }), "record-bearing objects"],
    [{ type: 3 }, "complete dynamic relocation inspection"],
    [{ flags: 0x50000001 }, "GNU soft-float declaration"],
    [{ flags: 0x50001801 }, "option bits 0x800"],
    [
      {
        limitations: [
          { kind: "unexamined_declarations", message: "unread declarations" },
        ],
      },
      "unread declarations",
    ],
  ] satisfies [Partial<MipsElfMetadata>, string][])(
    "refuses unverified MIPS32 Release 1 relocatable declarations %j",
    (change, reason) => {
      const ghidra = new GhidraProvider(config, silentLogger, {}, host);
      expect(
        ghidra.inspectTargetSupport(
          target({
            type: 1,
            flags: 0x50001001,
            abiFlags: null,
            gnuAttributes: { fpAbi: 3, msa: null },
            ...change,
          }),
        ),
      ).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining(reason),
      });
    },
  );

  it("refuses a Release 1 relocatable when ABI-record presence is unknown", () => {
    const binary = target({
      type: 1,
      flags: 0x50001001,
      gnuAttributes: { fpAbi: 3, msa: null },
    });
    if (binary.kind !== "executable" || binary.architecture !== "mips")
      throw new Error("expected MIPS target");
    const metadata = { ...binary.mips };
    delete metadata.abiFlags;
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(
      ghidra.inspectTargetSupport({ ...binary, mips: metadata }),
    ).toMatchObject({
      status: "unsupported",
      reason: expect.stringContaining(
        "ABI flags record has not been inspected",
      ),
    });
  });
});

describe("soft-float MIPS storage", () => {
  it("commits the soft-float o32 policy and reports its session outcome", async () => {
    const soft = target(softFloat);
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(ghidra.inspectTargetSupport(soft).status).toBe("supported");
    const { profile, client } = await session(soft, report);
    expect(profile.parameters.mips_soft_float_storage).toBe(
      "o32-soft-float-prototype-v1",
    );
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("model hard-float o32 only"),
        expect.stringContaining(
          "5 functions and 1 function-pointer definitions use __rea_soft_float.",
        ),
      ]),
    );
    const hard = await session(target(), undefined);
    expect(hard.profile.parameters).not.toHaveProperty(
      "mips_soft_float_storage",
    );
  });

  it("admits the ODDSPREG default that soft-float toolchains emit, but no other flags", () => {
    const ghidra = new GhidraProvider(config, silentLogger, {}, host);
    expect(
      ghidra.inspectTargetSupport(
        target(abi({ cpr1Size: 0, fpAbi: 3, flags1: 1 })),
      ).status,
    ).toBe("supported");
    expect(
      ghidra.inspectTargetSupport(
        target(abi({ cpr1Size: 0, fpAbi: 3, flags1: 2 })),
      ),
    ).toMatchObject({
      status: "unsupported",
      reason: expect.stringContaining("general flags"),
    });
  });

  it("admits relocatable objects under their own lane with coordinate limitations", async () => {
    const relocatable = target({ type: 1 });
    const { profile, client } = await session(relocatable, undefined);
    expect(profile.parameters.mips_support_lane).toBe(
      "elf32-rel-o32-arch32r2-standard",
    );
    const executable = await session(target(), undefined);
    expect(executable.profile.parameters.mips_support_lane).toBe(
      "elf32-exec-o32-arch32r2-standard",
    );
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    expect(health.value.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("analysis coordinates"),
        expect.stringContaining("EXTERNAL block"),
      ]),
    );
    const executableHealth = await executable.client.execute("health", {});
    if (!executableHealth.ok) throw executableHealth.error;
    expect(executableHealth.value.limitations.join(" ")).not.toContain(
      "Relocatable MIPS ELF",
    );
  });

  it.each([
    {
      reason:
        "a soft-float session without a storage report before any analysis call",
      value: target(softFloat),
      storageReport: undefined,
      operation: "list_procedures",
    },
    {
      reason: "soft-float storage reported by a hard-float session",
      value: target(),
      storageReport: report,
      operation: "health",
    },
  ] as const)(
    "rejects $reason",
    async ({ value, storageReport, operation }) => {
      const { counts, client } = await session(value, storageReport);
      const failed = await client.execute(operation, {});
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error._tag).toBe("ProviderAdapterError");
      expect(counts).toEqual({ starts: 1, calls: 0, closes: 1 });
    },
  );
});

describe("profile resolved for another target", () => {
  const recordless = (flags: number, change: Partial<MipsElfMetadata> = {}) =>
    target({ flags, abiFlags: null, ...change });
  const mips16 = (byteOrder: "little" | "big") =>
    target({
      type: 3,
      flags: 0x74001005,
      abiFlags: null,
      byteOrder,
      sharedLoad: {
        status: "complete",
        relocationCount: 0,
        relocationTypes: [],
        symbolRelativeCount: 0,
        loadAddresses: [],
        prelinkBase: null,
      },
    });
  const METADATA = "mips_elf_metadata_mismatch";
  const LANE = "mips_lane_mismatch";
  const PINNED = "pinned_language_not_established";
  const STORAGE = "mips_soft_float_storage_mismatch";
  const legacy = recordless(0x50000001);
  const x86: BinaryTarget = {
    path: "/fixture.elf",
    sha256: "a".repeat(64),
    kind: "executable",
    format: "elf",
    architecture: "x86_64",
    availableArchitectures: ["x86_64"],
  };

  it.each<[string, BinaryTarget, BinaryTarget, string]>([
    [
      "another byte order",
      recordless(0x50000001, { byteOrder: "big" }),
      legacy,
      METADATA,
    ],
    ["another shared byte order", mips16("big"), mips16("little"), METADATA],
    ["other flags in one lane", recordless(0x70000001), legacy, METADATA],
    ["MIPS32 for a MIPS-I target", recordless(1), legacy, LANE],
    ["MIPS-I for a MIPS32 target", legacy, recordless(1), LANE],
    ["a target with FP64", recordless(0x50000201), legacy, PINNED],
    ["a target with NAN2008", recordless(0x50000401), legacy, PINNED],
    ["a target with an ASE", recordless(0x54000001), legacy, PINNED],
    ["a target with a machine", recordless(0x50910001), legacy, PINNED],
    ["a target Ghidra selects itself", target(), legacy, PINNED],
    ["a target that is not MIPS", x86, legacy, PINNED],
    ["hard float for soft float", target(softFloat), target(), STORAGE],
    ["soft float for hard float", target(), target(softFloat), STORAGE],
  ])(
    "is refused before Ghidra starts: %s",
    async (_name, value, profileFor, rejection) => {
      const { counts, client } = await session(value, report, profileFor);
      expect(await client.execute("health", {})).toMatchObject(
        rejects(rejection),
      );
      expect(counts.starts).toBe(0);
      if (rejection === PINNED)
        expect(ghidraPinnedLanguage(value)).toBeUndefined();
    },
  );
});
