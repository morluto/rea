import { describe, expect, it } from "vitest";
import { parseConfig } from "../config/parseConfig.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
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
import { GhidraProvider } from "./GhidraProvider.js";
import { ghidraXtensaLimitations } from "./GhidraXtensaProfile.js";

const configFor = () => {
  const parsed = parseConfig({ GHIDRA_INSTALL_DIR: "/ghidra" });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};
const ghidra = () => new GhidraProvider(configFor(), silentLogger, {}, host);

/** ESP-IDF ESP32/S2/S3 application headers: ELF32 LE ET_EXEC, e_flags 0x300. */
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
    // Header facts that #11178 admits stay admitted.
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

  it("limits call0 data flow across calls and leaves windowed code unlimited", () => {
    expect(ghidraXtensaLimitations(target())).toEqual([]);
    const [limitation, ...rest] = ghidraXtensaLimitations(target(CALL0));
    expect(rest).toEqual([]);
    expect(limitation).toMatch(/^Call0 ABI \(ABI=1 in \.xtensa\.info\):/u);
    expect(limitation).toContain("a8-a11");
    expect(limitation).toContain("a12-a15");
  });

  // Each case changes one declaration of an admitted target. The second column
  // is what the refusal must name: the offending value or the reader's reason.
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
