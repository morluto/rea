import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../config/parseConfig.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ok } from "../domain/result.js";
import type {
  BinaryTarget,
  XtensaElfMetadata,
} from "../domain/binaryTargetTypes.js";
import { HopperProvider } from "../hopper/HopperProvider.js";
import { hopperLoaderArgsForTarget } from "../hopper/HopperAnalysisProfile.js";
import { IdaProvider } from "../ida/IdaProvider.js";
import { KunaProvider } from "../kuna/KunaProvider.js";
import { silentLogger } from "../logger.js";
import { ghidraProfileInstallationHost as host } from "./GhidraInstallation.fixture.js";
import type { GhidraClientOptions } from "./GhidraClientTypes.js";
import { GhidraProvider } from "./GhidraProvider.js";
import type { GhidraProviderClientFactory } from "./GhidraProviderClient.js";
import {
  GHIDRA_MUTATING_OPERATIONS,
  GHIDRA_SESSION_CAPABILITIES,
} from "./GhidraSessionValues.js";
import {
  ghidraXtensaCall0Limitations,
  ghidraXtensaExistingProjectLimitations,
  ghidraXtensaLanguageUnsupportedReason,
  ghidraXtensaLoopLimitations,
  type GhidraXtensaCall0Report,
  type GhidraXtensaLoopReport,
  ghidraXtensaRuleReportSchema,
  type GhidraXtensaRuleReport,
} from "./GhidraXtensaProfile.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

const configFor = (environment: NodeJS.ProcessEnv = {}) => {
  const parsed = parseConfig({ GHIDRA_INSTALL_DIR: "/ghidra", ...environment });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};
const ghidra = (
  environment: NodeJS.ProcessEnv = {},
  clientFactory?: GhidraProviderClientFactory,
) =>
  new GhidraProvider(
    configFor(environment),
    silentLogger,
    {},
    host,
    clientFactory,
  );

const HEADER = {
  elfClass: 32,
  byteOrder: "little",
  type: 2,
  flags: 0x300,
} as const satisfies XtensaElfMetadata;
const target = (
  change: Partial<XtensaElfMetadata> = {},
  xtensa: XtensaElfMetadata = {
    ...HEADER,
    abi: { status: "declared", abi: "windowed" },
    literals: { status: "declared", literals: "pc-relative" },
    ...change,
  },
): BinaryTarget => ({
  path: "/firmware.elf",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "elf",
  architecture: "xtensa",
  availableArchitectures: ["xtensa"],
  xtensa,
});

const ADMITTED =
  "REA opens an Xtensa ELF in Ghidra only when its .xtensa.info section declares PC-relative literals (USE_ABSOLUTE_LITERALS=0) and the windowed (ABI=0) or call0 (ABI=1) ABI. No setting changes this check.";
const CALL0 = { abi: { status: "declared", abi: "call0" } } as const;
const DUPLICATE_LITERALS =
  "The Xtensa_Info note declares USE_ABSOLUTE_LITERALS more than once.";

describe("Ghidra Xtensa .xtensa.info admission", () => {
  it.each([
    [{}],
    [{ byteOrder: "big" }],
    [{ type: 1 }],
    [{ flags: 0 }],
    [CALL0],
  ] satisfies [Partial<XtensaElfMetadata>][])(
    "admits PC-relative literal declarations with %j",
    (change) => {
      expect(ghidra().inspectTargetSupport(target(change))).toMatchObject({
        status: "supported",
      });
    },
  );

  it.each([
    [
      { literals: { status: "declared", literals: "absolute" } },
      "USE_ABSOLUTE_LITERALS=1",
    ],
    [
      { literals: { status: "unrecognized", value: "2" } },
      "USE_ABSOLUTE_LITERALS=2",
    ],
    [
      { literals: { status: "absent" }, abi: { status: "absent" } },
      "has no .xtensa.info section",
    ],
    [
      { literals: { status: "unavailable", reason: DUPLICATE_LITERALS } },
      DUPLICATE_LITERALS,
    ],
    [{ abi: { status: "unrecognized", value: "2" } }, "ABI=2"],
    [
      { abi: { status: "unavailable", reason: "A note is truncated." } },
      "A note is truncated.",
    ],
  ] satisfies [Partial<XtensaElfMetadata>, string][])(
    "refuses an Xtensa declaration Ghidra would misread %j",
    async (change, named) => {
      const provider = ghidra();
      const value = target(change);
      const support = provider.inspectTargetSupport(value);
      expect(support).toMatchObject({
        status: "unsupported",
        code: "architecture_unsupported",
        reason: expect.stringContaining(named),
      });
      expect(support.reason?.endsWith(ADMITTED)).toBe(true);
      const resolved = await provider.resolveAnalysisProfile(value);
      expect(resolved.ok).toBe(false);
      if (!resolved.ok)
        expect(projectAnalysisError(resolved.error)).toMatchObject({
          code: "unsupported_target",
          details: {
            operation: "resolve_analysis_profile",
            failure_kind: "unsupported",
            reason: support.reason,
          },
        });
    },
  );

  it("names the literal declaration first when both are unsupported", () => {
    const support = ghidra().inspectTargetSupport(
      target({
        abi: { status: "unrecognized", value: "2" },
        literals: { status: "declared", literals: "absolute" },
      }),
    );
    expect(support.reason).toContain("USE_ABSOLUTE_LITERALS=1");
    expect(support.reason).not.toContain("ABI=2");
  });

  it.each([
    ["literal", HEADER],
    [
      "ABI",
      { ...HEADER, literals: { status: "declared", literals: "pc-relative" } },
    ],
  ] satisfies [string, XtensaElfMetadata][])(
    "refuses a target whose %s declaration was never inspected",
    (declaration, metadata) => {
      expect(ghidra().inspectTargetSupport(target({}, metadata))).toMatchObject(
        {
          status: "unsupported",
          code: "architecture_unsupported",
          reason: expect.stringContaining(
            `did not inspect this Xtensa ELF's .xtensa.info declarations, so its ${declaration === "ABI" ? "ABI" : "literal addressing"} is unknown`,
          ),
        },
      );
    },
  );

  it("does not widen Windows P0", () => {
    const windows = new GhidraProvider(
      configFor(),
      silentLogger,
      {},
      { ...host, platform: "win32" },
    );
    expect(windows.inspectTargetSupport(target()).status).toBe("unsupported");
  });

  it("names Xtensa when Hopper, IDA and Kuna decline it", () => {
    const hopper = new HopperProvider(configFor(), silentLogger, {}, "linux");
    const hopperSupport = hopper.inspectTargetSupport(target());
    expect(hopperSupport).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
      reason: expect.stringMatching(/xtensa/iu),
    });
    expect(hopperSupport.reason).toContain("Ghidra");
    expect(hopperLoaderArgsForTarget(target())).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/xtensa/iu) },
    });
    const ida = new IdaProvider(configFor(), {}).inspectTargetSupport(target());
    expect(ida).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
      reason: expect.stringMatching(/no verified xtensa lane/iu),
    });
    expect(new KunaProvider({}).inspectTargetSupport(target())).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
    });
  });
});

const CALL0_REPORT: GhidraXtensaCall0Report = {
  policy: "call0-prototype-v1",
  functions: 4,
  definitions: 1,
};

const LOOP_REPORT: GhidraXtensaLoopReport = {
  policy: "loop-back-v1",
  loops: 12,
  repeating: 12,
};

const RULE_REPORT: GhidraXtensaRuleReport = {
  policy: "convert-v1",
  corrected: ["ceil.s", "floor.s", "nsa", "round.s", "trunc.s", "utrunc.s"],
  unrecognized: [],
};

const session = (
  reported: GhidraXtensaCall0Report | undefined,
  existingProject = false,
) => ({
  name: "REA Ghidra bridge" as const,
  run_id: "11111111-1111-4111-8111-111111111111",
  profile_digest: "b".repeat(64),
  provider: { id: "ghidra" as const, version: "12.2" },
  ...(existingProject
    ? {
        read_only: true as const,
        existing_project: true as const,
        analysis_complete: null,
        capabilities: GHIDRA_SESSION_CAPABILITIES.filter(
          (name) => !GHIDRA_MUTATING_OPERATIONS.has(name),
        ),
      }
    : {
        read_only: false as const,
        analysis_complete: true,
        capabilities: [...GHIDRA_SESSION_CAPABILITIES],
      }),
  analysis_timed_out: false,
  target: {
    name: "firmware.elf",
    language_id: "Xtensa:LE:32:default",
    compiler_spec_id: "default",
    image_base: "0x0",
    default_address_space: "ram",
    sha256: "a".repeat(64),
  },
  ...(reported === undefined ? {} : { xtensa_calling_convention: reported }),
});

const call0Session = async (
  value: BinaryTarget,
  reported: GhidraXtensaCall0Report | undefined,
  profileFor: BinaryTarget = value,
  environment: NodeJS.ProcessEnv = {},
  looped: { readonly report: GhidraXtensaLoopReport | undefined } = {
    report: LOOP_REPORT,
  },
  ruled: { readonly report: GhidraXtensaRuleReport | undefined } = {
    report: RULE_REPORT,
  },
) => {
  const counts = { starts: 0, calls: 0, closes: 0 };
  const launches: GhidraClientOptions[] = [];
  const existingProject = environment.REA_GHIDRA_PROJECT_PATH !== undefined;
  const provider = ghidra(environment, (options) => {
    launches.push(options);
    return {
      start: () => {
        counts.starts++;
        return Promise.resolve(
          ok({
            ...session(reported, existingProject),
            ...(existingProject
              ? {}
              : { xtensa_hardware_loops: looped.report }),
            xtensa_instruction_rules: ruled.report,
          }),
        );
      },
      callTool: () => {
        counts.calls++;
        return Promise.resolve(ok([]));
      },
      close: () => {
        counts.closes++;
        return Promise.resolve(ok(null));
      },
    };
  });
  const resolved = await provider.resolveAnalysisProfile(profileFor);
  if (!resolved.ok || resolved.value.profile === null)
    throw new Error("expected an Xtensa profile");
  return {
    counts,
    launches,
    profile: resolved.value.profile,
    client: provider.createClient(value, resolved.value.profile),
  };
};

const delivered = async (
  client: Awaited<ReturnType<typeof call0Session>>["client"],
) => {
  try {
    const health = await client.execute("health", {});
    if (!health.ok) throw health.error;
    return health.value.limitations;
  } finally {
    await client.close();
  }
};

describe("Ghidra Xtensa call0 prototype", () => {
  it("commits the call0 prototype only for call0 and keeps the header-selected language", async () => {
    const call0 = await call0Session(target(CALL0), CALL0_REPORT);
    expect(call0.profile.parameters).toMatchObject({
      language_id: "auto-from-header",
      compiler_spec_id: "auto-default",
      xtensa_calling_convention: "call0-prototype-v1",
    });
    const windowed = await call0Session(target(), undefined);
    expect(windowed.profile.parameters).not.toHaveProperty(
      "xtensa_calling_convention",
    );
    expect(windowed.profile.digest).not.toBe(call0.profile.digest);
  });

  it("launches the call0 prototype and delivers its reported outcome", async () => {
    const { client, launches } = await call0Session(
      target(CALL0),
      CALL0_REPORT,
    );
    const limitations = await delivered(client);
    expect(launches).toEqual([
      expect.objectContaining({
        launcher: expect.objectContaining({
          options: expect.objectContaining({ xtensaCall0: true }),
        }),
      }),
    ]);
    expect(limitations).toEqual(
      expect.arrayContaining([
        ...ghidraXtensaCall0Limitations(true, CALL0_REPORT),
      ]),
    );
    expect(limitations).toContain(
      "Call0 prototype outcome: REA assigned __call0 to 4 functions (external functions included; thunks follow their targets) and 1 function definitions.",
    );
  });

  it("launches windowed targets without the prototype or its limitations", async () => {
    const { client, launches } = await call0Session(target(), undefined);
    const limitations = await delivered(client);
    expect(launches[0]?.launcher).not.toHaveProperty("options.xtensaCall0");
    expect(limitations.join("\n")).not.toContain("Call0");
  });

  it.each([
    {
      reason: "a call0 session without a prototype report",
      value: target(CALL0),
      reported: undefined,
    },
    {
      reason: "a call0 prototype reported by a windowed session",
      value: target(),
      reported: CALL0_REPORT,
    },
  ] as const)("rejects $reason", async ({ value, reported }) => {
    const { counts, client } = await call0Session(value, reported);
    const failed = await client.execute("list_procedures", {});
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error._tag).toBe("ProviderAdapterError");
    expect(counts).toEqual({ starts: 1, calls: 0, closes: 1 });
  });

  it("refuses a profile whose call0 policy disagrees with the target", async () => {
    for (const [value, profileFor] of [
      [target(CALL0), target()],
      [target(), target(CALL0)],
    ] as const) {
      const { counts, client } = await call0Session(
        value,
        CALL0_REPORT,
        profileFor,
      );
      const failed = await client.execute("health", {});
      expect(failed.ok).toBe(false);
      expect(counts.starts).toBe(0);
    }
  });

  it("reads call0 in an existing project as the caller left it, with a limitation", async () => {
    const root = await createTestTempDirectory("rea-xtensa-call0-project-");
    await mkdir(join(root, "selected.rep"));
    await writeFile(join(root, "selected.gpr"), "marker");
    const { client, launches, profile } = await call0Session(
      target(CALL0),
      CALL0_REPORT,
      target(CALL0),
      { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") },
    );
    expect(profile.parameters).toMatchObject({
      import_mode: "existing-project-private-copy",
    });
    expect(profile.parameters).not.toHaveProperty("xtensa_calling_convention");
    try {
      const health = await client.execute("health", {});
      if (!health.ok) throw health.error;
      expect(launches[0]?.launcher).not.toHaveProperty("options.xtensaCall0");
      expect(health.value.limitations).toEqual(
        expect.arrayContaining([
          ...ghidraXtensaExistingProjectLimitations(target(CALL0)),
        ]),
      );
      expect(health.value.limitations.join("\n")).not.toContain(
        "Call0 prototype outcome",
      );
      const procedures = await client.execute("list_procedures", {});
      if (!procedures.ok) throw procedures.error;
      expect(
        procedures.value.sourceEvidence?.map(
          (source) => source.normalized_result,
        ),
      ).toEqual([
        { origin: "caller-project", xtensa_calling_convention: CALL0_REPORT },
      ]);
    } finally {
      await client.close();
    }
    expect(ghidraXtensaExistingProjectLimitations(target())).toEqual([]);
  });
});

describe("Ghidra Xtensa hardware loops", () => {
  it.each([
    ["windowed", target(), undefined],
    ["call0", target(CALL0), CALL0_REPORT],
  ] as const)(
    "commits the loop step for %s code and says what it did",
    async (_abi, value, reported) => {
      const { client, launches, profile } = await call0Session(value, reported);
      expect(profile.parameters).toMatchObject({
        xtensa_hardware_loops: "loop-back-v1",
      });
      const limitations = await delivered(client);
      expect(launches[0]?.launcher).toHaveProperty("options.xtensaLoops", true);
      expect(limitations).toEqual(
        expect.arrayContaining([...ghidraXtensaLoopLimitations(LOOP_REPORT)]),
      );
    },
  );

  it("names the language setting that does not fit an Xtensa file", async () => {
    const refused = await ghidra({
      REA_GHIDRA_LANGUAGE_ID: "x86:LE:32:default",
    }).resolveAnalysisProfile(target());
    expect(refused).toMatchObject({
      ok: false,
      error: {
        settings: [
          {
            setting: "REA_GHIDRA_LANGUAGE_ID",
            constraint: expect.stringContaining("Unset REA_GHIDRA_LANGUAGE_ID"),
          },
        ],
      },
    });
    for (const languageId of [undefined, "Xtensa:LE:32:default"])
      expect(ghidraXtensaLanguageUnsupportedReason(target(), languageId)).toBe(
        null,
      );
  });

  it("refuses a profile from before the loop step", async () => {
    const { profile, client } = await call0Session(target(), undefined);
    await client.close();
    const { xtensa_hardware_loops: _, ...parameters } = profile.parameters;
    expect(_).toBe("loop-back-v1");
    const stale = ghidra().createClient(target(), { ...profile, parameters });
    const failed = await stale.execute("health", {});
    expect(failed.ok).toBe(false);
    if (!failed.ok)
      expect(JSON.stringify(projectAnalysisError(failed.error))).toContain(
        "hardware-loop policy",
      );
  });

  it("rejects a session that reports no loop step", async () => {
    const { counts, client } = await call0Session(
      target(),
      undefined,
      target(),
      {},
      { report: undefined },
    );
    const failed = await client.execute("list_procedures", {});
    expect(failed.ok).toBe(false);
    expect(counts).toEqual({ starts: 1, calls: 0, closes: 1 });
  });

  it("states the loops it left alone, and nothing for code without loops", () => {
    expect(ghidraXtensaLoopLimitations(undefined)).toEqual([]);
    expect(
      ghidraXtensaLoopLimitations({ ...LOOP_REPORT, loops: 0, repeating: 0 }),
    ).toEqual([]);
    expect(
      ghidraXtensaLoopLimitations({ ...LOOP_REPORT, repeating: 11 }),
    ).toEqual([expect.stringMatching(/11 of 12 loops.*one of those says so/u)]);
  });
});

describe("Ghidra Xtensa instruction rules", () => {
  it("commits the corrected rules and hands them to the session", async () => {
    const { client, launches, profile } = await call0Session(
      target(),
      undefined,
    );
    expect(profile.parameters).toMatchObject({
      xtensa_instruction_rules: "convert-v1",
    });
    await delivered(client);
    expect(launches[0]?.launcher).toHaveProperty("options.xtensaRules", true);
  });

  it("refuses a profile from before the corrected rules", async () => {
    const { profile, client } = await call0Session(target(), undefined);
    await client.close();
    const { xtensa_instruction_rules: _, ...parameters } = profile.parameters;
    expect(_).toBe("convert-v1");
    const stale = ghidra().createClient(target(), { ...profile, parameters });
    const failed = await stale.execute("health", {});
    expect(failed.ok).toBe(false);
    if (!failed.ok)
      expect(JSON.stringify(projectAnalysisError(failed.error))).toContain(
        "Xtensa instruction rules",
      );
  });

  it.each(["fresh import", "existing project"])(
    "rejects a session on a %s that reports no corrected rules",
    async (mode) => {
      const root = await createTestTempDirectory("rea-xtensa-rules-");
      await mkdir(join(root, "selected.rep"));
      await writeFile(join(root, "selected.gpr"), "marker");
      const { counts, client } = await call0Session(
        target(),
        undefined,
        target(),
        mode === "fresh import"
          ? {}
          : { REA_GHIDRA_PROJECT_PATH: join(root, "selected.gpr") },
        { report: LOOP_REPORT },
        { report: undefined },
      );
      const failed = await client.execute("list_procedures", {});
      expect(failed.ok).toBe(false);
      expect(counts).toEqual({ starts: 1, calls: 0, closes: 1 });
    },
  );

  it.each([
    [[], []],
    [["nsa"], ["nsa"]],
    [RULE_REPORT.corrected, ["nsa"]],
  ])(
    "rejects a report that does not name each rule once",
    (corrected, unrecognized) => {
      expect(
        ghidraXtensaRuleReportSchema.safeParse({
          ...RULE_REPORT,
          corrected,
          unrecognized,
        }).success,
      ).toBe(false);
    },
  );

  it("accepts a rule that REA left alone", () => {
    expect(
      ghidraXtensaRuleReportSchema.safeParse({
        ...RULE_REPORT,
        corrected: RULE_REPORT.corrected.filter((name) => name !== "nsa"),
        unrecognized: ["nsa"],
      }).success,
    ).toBe(true);
  });
});
