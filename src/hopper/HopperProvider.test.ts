import { gamecubeDolTargetFixture } from "../domain/gamecubeDol.fixture.js";
import { espAppTargetFixture } from "../domain/espAppTarget.fixture.js";
import { AnalysisSettings } from "../application/AnalysisSettings.js";
import { runtimeAnalysisConfig } from "../config/runtimeAnalysisSettings.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { parseConfig } from "../config/parseConfig.js";
import {
  ELF_METADATA_ARCHITECTURES,
  type BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import { silentLogger } from "../logger.js";
import { err, ok } from "../domain/result.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../domain/analysisErrorCore.js";
import { hopperDeclinedArchitectureReason } from "./HopperAnalysisProfile.js";
import { HopperClient } from "./HopperClient.js";
import { procedureIdentity as identity } from "./HopperReplyContracts.fixture.js";
import { HopperProvider } from "./HopperProvider.js";
import { HOPPER_PROVIDER_IDENTITY } from "./HopperProviderMetadata.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import {
  ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
  encryptedMacho,
  encryptedUniversalMacho,
} from "../domain/apple/machoEncryption.fixture.js";
import { cancelReadWithFailingClose } from "../../tests/support/cancelReadWithFailingClose.js";
import { MachoEncryptionObservation } from "../providers/MachoEncryptionObservation.js";
import { createDeferred } from "../../tests/fixtures/binarySession.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { rawLoadAtEntry } from "../domain/rawBinary.fixture.js";
import { isSnapshotCacheable } from "../application/binary/AnalysisSnapshotCache.js";
import { routeAllowsSnapshotReplay } from "../application/binary/SessionProviderPolicy.js";
import type { SessionProviderRoute } from "../application/binary/SessionProviderRouter.js";

describe("Hopper provider capabilities", () => {
  it("does not replay snapshots for mutable Hopper document observations", () => {
    const config = parseConfig({});
    if (!config.ok) throw config.error;
    const provider = new HopperProvider(config.value, silentLogger, {});
    const capabilities = provider.capabilities();
    const route: SessionProviderRoute = {
      identity: provider.identity(),
      capabilities: new Map(capabilities.map((item) => [item.operation, item])),
      profile: null,
      binding: null,
      selection: undefined,
      createClient: () => {
        throw new Error("No client needed");
      },
    };
    const readable = capabilities.filter(
      (item) => item.available && !item.effects.mutatesArtifact,
    );
    expect(readable.length).toBeGreaterThan(0);
    for (const descriptor of readable) {
      expect(descriptor.cachePolicy).toBe("live");
      expect(routeAllowsSnapshotReplay(route, descriptor.operation)).toBe(
        false,
      );
      expect(
        isSnapshotCacheable(descriptor.operation, descriptor, {
          document: "selected",
          address: "0x1000",
        }),
      ).toBe(false);
    }
    expect(routeAllowsSnapshotReplay(route, "get_call_graph")).toBe(false);
  });
});

describe("Hopper provider target support", () => {
  it("preserves ESP app controls when directing the caller to Ghidra", async () => {
    const config = parseConfig({});
    if (!config.ok) throw config.error;
    const provider = new HopperProvider(config.value, silentLogger, {});
    const target = espAppTargetFixture("ota_0");
    const support = provider.inspectTargetSupport(target);
    expect(support).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      diagnostics: {
        selection: {
          format: "esp-app-program",
          occurrence_id: target.espApp.occurrence_id,
          chip: "esp32c3",
          flash_offset: "0x0",
          partition_table_offset: "0x9000",
        },
      },
    });
    expect(support.reason).toContain('open_binary with provider_id "ghidra"');
    expect(support.reason).toContain(target.espApp.occurrence_id);
    expect(await provider.resolveAnalysisProfile(target)).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        remediationAction: expect.stringContaining(target.espApp.occurrence_id),
      },
    });
  });

  it("declines caller-selected gamecube-dol targets before the ELF powerpc gate", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new HopperProvider(config.value, silentLogger, {});
    expect(
      provider.inspectTargetSupport(gamecubeDolTargetFixture()),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      reason: expect.stringContaining("gamecube-dol"),
    });
  });
  it("declines headerless raw-binary targets with a Ghidra-directed reason", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new HopperProvider(config.value, silentLogger, {});
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/ecu.bin",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "raw-binary",
        architecture: "arm",
        availableArchitectures: ["arm"],
        rawLoad: rawLoadAtEntry("0x8000000"),
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      reason: expect.stringContaining("Ghidra"),
    });
  });
  it("declines DOS MZ targets with a provider-specific support reason", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new HopperProvider(config.value, silentLogger, {});
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/legacy.exe",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "dos-mz",
        architecture: "x86",
        availableArchitectures: ["x86"],
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      reason: expect.stringContaining("Ghidra"),
    });
  });
  it("declines each family Ghidra may admit without stating a Ghidra lane status", () => {
    const families = [...ELF_METADATA_ARCHITECTURES, "hexagon"] as const;
    const reasons = families.map((family) =>
      hopperDeclinedArchitectureReason(family),
    );
    for (const [index, family] of families.entries()) {
      expect(reasons[index]).toContain(family);
      expect(reasons[index]).toContain("Ghidra");
    }
    expect(
      new Set(
        reasons.map((reason, index) =>
          reason.replaceAll(families[index] ?? "", "<family>"),
        ),
      ).size,
    ).toBe(1);
  });
  it.each([
    {
      path: "/tmp/chre_pal.so",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "elf",
      architecture: "hexagon",
      availableArchitectures: ["hexagon"],
    },
    {
      path: "/tmp/router.elf",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "elf",
      architecture: "mips",
      availableArchitectures: ["mips"],
      mips: { elfClass: 32, byteOrder: "big", type: 2, flags: 0 },
    },
  ] as const satisfies readonly BinaryTarget[])(
    "declines $architecture targets with the owned reason",
    (target) => {
      const config = parseConfig({});
      if (!config.ok) throw new Error("expected valid configuration");
      const provider = new HopperProvider(config.value, silentLogger, {});
      expect(provider.inspectTargetSupport(target)).toMatchObject({
        status: "unsupported",
        code: "architecture_unsupported",
        reason: hopperDeclinedArchitectureReason(target.architecture),
      });
    },
  );
  it("declines thin arm64_32 Mach-O targets without a verified lane", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new HopperProvider(config.value, silentLogger, {});
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/watch.o",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "mach-o",
        architecture: "arm64_32",
        availableArchitectures: ["arm64_32"],
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
      reason: expect.stringContaining("arm64_32"),
    });
  });
});

describe("Hopper Xtensa support", () => {
  it("declines Xtensa with the Ghidra-directed reason", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new HopperProvider(config.value, silentLogger, {});
    const target = {
      path: "/tmp/esp32s3.elf",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "elf",
      architecture: "xtensa",
      availableArchitectures: ["xtensa"],
      xtensa: { elfClass: 32, byteOrder: "little", type: 2, flags: 0 },
    } as const satisfies BinaryTarget;
    expect(provider.inspectTargetSupport(target)).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
      reason: hopperDeclinedArchitectureReason("xtensa"),
    });
  });
});

describe("Hopper relationship coverage", () => {
  it.each([
    ["procedure_callers", ["callers"]],
    ["procedure_callees", ["callees"]],
    ["analyze_function", ["callers", "callees"]],
  ] as const)(
    "retains %s observations without claiming exhaustive relationships",
    async (operation, directions) => {
      const config = parseConfig({});
      if (!config.ok) throw config.error;
      const source =
        operation === "analyze_function"
          ? {
              procedure: { ...identity("0x1000"), signature: null, locals: [] },
              pseudocode: "",
              assembly: [],
              comments: [],
              callers: [],
              callees: [identity("0x2000")],
              incoming_references: [],
              outgoing_references: [],
              referenced_strings: [],
              referenced_names: [],
              basic_blocks: [],
              native_api: null,
              native_value_flow: null,
              limitations: [],
            }
          : operation === "procedure_callees"
            ? ["0x2000"]
            : [];
      const originalSource = structuredClone(source);
      const callTool = vi
        .spyOn(HopperClient.prototype, "callTool")
        .mockImplementation((method) =>
          Promise.resolve(
            ok(
              method === "rea_caller_base"
                ? {
                    target: identity("0x1000"),
                    instructions: ["0x1000"],
                    instructions_complete: true,
                    callers: [],
                    callers_complete: true,
                  }
                : method === "rea_caller_scan_target"
                  ? {
                      target: identity("0x1000"),
                      instructions: ["0x1000"],
                      instructions_complete: true,
                    }
                  : method === "rea_caller_scan_page"
                    ? {
                        start: 0,
                        next: 0,
                        total: 0,
                        items: [],
                        oversized: false,
                      }
                    : source,
            ),
          ),
        );
      const client = new HopperProvider(
        config.value,
        silentLogger,
        {},
        "linux",
      ).createClient({
        path: "/tmp/fixture.hop",
        sha256: "a".repeat(64),
        kind: "database",
        format: "analysis-database",
        databaseEngine: "hopper",
      });
      try {
        const observed = await client.execute(operation, {
          procedure: "0x1000",
        });
        if (!observed.ok) throw observed.error;
        expect(observed.value.result).toEqual(originalSource);
        expect(source).toEqual(originalSource);
        if (operation === "procedure_callers") {
          expect(observed.value.rawResult).toMatchObject({
            native_result: {
              callers: [],
              callers_complete: true,
              instructions_complete: true,
              target: { address: "0x1000" },
            },
            forward_observations: {
              call_references: [],
              call_site_callers: [],
            },
          });
          expect(observed.value.rawResult).toMatchObject({
            native_result: expect.not.objectContaining({
              instructions: expect.any(Array),
            }),
          });
        }
        if (operation === "procedure_callees")
          expect(observed.value.rawResult).toBeNull();
        expect(observed.value.relationshipCoverage).toMatchObject({
          status: "unknown",
          limited_directions: directions,
          reason: expect.stringContaining(
            operation === "procedure_callees"
              ? "resolved tail calls"
              : "reconciliation examined",
          ),
        });
      } finally {
        try {
          await client.close();
        } finally {
          callTool.mockRestore();
        }
      }
    },
  );
});

describe("Hopper caller reconciliation failures", () => {
  it("keeps the native caller reply when a later scan page fails", async () => {
    const config = parseConfig({});
    if (!config.ok) throw config.error;
    const native = {
      target: identity("0x1000"),
      instructions: ["0x1000"],
      instructions_complete: true,
      callers: ["0x1111"],
      callers_complete: true,
    };
    let pages = 0;
    const callTool = vi
      .spyOn(HopperClient.prototype, "callTool")
      .mockImplementation((method) => {
        if (method === "rea_caller_base") return Promise.resolve(ok(native));
        if (method !== "rea_caller_scan_page") return Promise.resolve(ok(null));
        pages += 1;
        if (pages === 1)
          return Promise.resolve(
            ok({
              start: 0,
              next: 1,
              total: 2,
              oversized: false,
              items: [
                {
                  caller: identity("0x3000"),
                  callees: ["0x1000"],
                  references: [],
                },
              ],
            }),
          );
        return Promise.resolve(
          err(
            new AnalysisOutputError(
              "rea_caller_scan_page",
              "bridge page failed",
            ),
          ),
        );
      });
    const client = new HopperProvider(
      config.value,
      silentLogger,
      {},
      "linux",
    ).createClient({
      path: "/tmp/fixture.hop",
      sha256: "a".repeat(64),
      kind: "database",
      format: "analysis-database",
      databaseEngine: "hopper",
    });
    try {
      const observed = await client.execute("procedure_callers", {
        procedure: "0x1000",
      });
      if (observed.ok) throw new Error("expected procedure_callers to fail");
      expect(observed.error.partialObservation).toMatchObject({
        kind: "hopper-caller-reconciliation",
        native_result: native,
        coverage: { status: "unknown", limited_directions: ["callers"] },
        scan: {
          examined_procedures: 1,
          procedure_total: 2,
          stop: { code: "page_failure" },
        },
        forward_destinations: {
          identities: [expect.objectContaining({ address: "0x3000" })],
          destinations: [
            expect.objectContaining({
              address: "0x1000",
              caller_addresses: ["0x3000"],
            }),
          ],
        },
      });
    } finally {
      try {
        await client.close();
      } finally {
        callTool.mockRestore();
      }
    }
  });
});

it.each(["search_strings", "search_procedures"] as const)(
  "reports the selected search mode limitations in Hopper %s results",
  async (operation) => {
    const config = parseConfig({});
    if (!config.ok) throw config.error;
    const rows = [{ address: "0x1000", value: "fixture" }];
    const call = vi
      .spyOn(HopperClient.prototype, "callTool")
      .mockResolvedValue(ok(rows));
    const provider = new HopperProvider(
      config.value,
      silentLogger,
      {},
      "linux",
    );
    const client = provider.createClient({
      path: "/tmp/fixture.hop",
      sha256: "a".repeat(64),
      kind: "database",
      format: "analysis-database",
      databaseEngine: "hopper",
    });
    try {
      const capability = provider
        .capabilities()
        .find((item) => item.operation === operation);
      expect(capability?.limitations).toContainEqual(
        expect.stringContaining("Regex mode uses ECMAScript Unicode semantics"),
      );
      const literal = await client.execute(operation, { pattern: "fixture" });
      const regex = await client.execute(operation, {
        pattern: "fixture|other",
        mode: "regex",
      });
      if (!literal.ok) throw literal.error;
      if (!regex.ok) throw regex.error;
      expect(literal.value.result).toEqual(rows);
      expect(regex.value.result).toEqual(rows);
      expect(literal.value.limitations).toContain(
        "Literal mode retains native casefold semantics.",
      );
      expect(literal.value.limitations).not.toContainEqual(
        expect.stringContaining("Regex mode uses ECMAScript Unicode semantics"),
      );
      expect(regex.value.limitations).toContainEqual(
        expect.stringContaining("Regex mode uses ECMAScript Unicode semantics"),
      );
      expect(regex.value.limitations).not.toContainEqual(
        expect.stringContaining(
          "Literal mode retains native casefold semantics",
        ),
      );
    } finally {
      try {
        await client.close();
      } finally {
        call.mockRestore();
      }
    }
  },
);

it("reports invalid regex configuration honestly without blocking capability discovery", () => {
  const environment = { REA_REGEX_MATCHING_DEADLINE_MS: "invalid" };
  const parsed = parseConfig(environment);
  if (!parsed.ok) throw parsed.error;
  const settings = new AnalysisSettings(environment);
  const provider = new HopperProvider(
    runtimeAnalysisConfig(parsed.value, settings.read),
    silentLogger,
    environment,
  );
  const limitation = () =>
    provider
      .capabilities()
      .find(({ operation }) => operation === "search_strings")
      ?.limitations.join(" ");
  expect(limitation()).toContain("invalid launch configuration");
  expect(limitation()).not.toContain("5000 ms matching deadline");
  expect(
    settings.update({
      changes: [
        { setting: "regex.matching_deadline_ms", action: "set", value: 3000 },
      ],
    }).ok,
  ).toBe(true);
  expect(settings.run(limitation)).toContain(
    "3000 ms matching deadline (source runtime)",
  );
  expect(
    settings.update({
      changes: [{ setting: "regex.matching_deadline_ms", action: "reset" }],
    }).ok,
  ).toBe(true);
  expect(limitation()).toContain("invalid launch configuration");
});

it("preserves pre-abort with invalid startup seed", async () => {
  const environment = { REA_HOPPER_STARTUP_TIMEOUT_MS: "invalid" };
  const parsed = parseConfig(environment);
  if (!parsed.ok) throw parsed.error;
  const settings = new AnalysisSettings(environment);
  const provider = new HopperProvider(
    runtimeAnalysisConfig(parsed.value, settings.read),
    silentLogger,
    environment,
  );
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  controller.abort(reason);
  const client = provider.createClient({
    path: "/tmp/test.hop",
    sha256: "a".repeat(64),
    kind: "database",
    format: "analysis-database",
    databaseEngine: "hopper",
  });
  const result = await client.execute(
    "health",
    {},
    { signal: controller.signal },
  );
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "HopperCancelledError" },
  });
  if (result.ok) throw new Error("Expected cancellation");
  expect(result.error.cause).toBe(reason);
  expect(await client.execute("health", {})).toMatchObject({
    ok: false,
    error: { _tag: "ConfigurationError" },
  });
  expect(await client.close()).toMatchObject({ ok: true });
});

describe("Hopper results on an encrypted Mach-O slice", () => {
  const openEncrypted = async (
    image: Buffer,
    options: {
      readonly loaderArgs?: readonly string[];
      readonly replaceAfterAdmission?: boolean;
      readonly universal?: { readonly prepared: boolean };
    } = {},
  ) => {
    const parsed = parseConfig({});
    if (!parsed.ok) throw parsed.error;
    const path = join(
      await createTestTempDirectory("rea-hopper-encrypted-"),
      "App",
    );
    await writeFile(path, image);
    const sha256 = createHash("sha256").update(image).digest("hex");
    if (options.replaceAfterAdmission === true)
      await writeFile(path, Buffer.alloc(image.length));
    const callTool = vi
      .spyOn(HopperClient.prototype, "callTool")
      .mockResolvedValue(ok([]));
    onTestFinished(() => callTool.mockRestore());
    const identity = { ...HOPPER_PROVIDER_IDENTITY, version: "fixture" };
    const slice = { offset: ENCRYPTED_UNIVERSAL_SLICE_OFFSET, size: 0x8000 };
    const client = new HopperProvider(
      { ...parsed.value, hopperLoaderArgs: options.loaderArgs ?? [] },
      silentLogger,
      {},
      "linux",
    ).createClient(
      options.universal === undefined
        ? {
            path,
            sha256,
            kind: "executable",
            format: "mach-o",
            architecture: "arm64",
            availableArchitectures: ["arm64"],
          }
        : {
            path,
            sha256,
            kind: "executable",
            format: "mach-o-universal",
            architecture: "arm64",
            availableArchitectures: ["arm64"],
            universalSlice: slice,
          },
      createAnalysisProfile(
        identity,
        options.universal === undefined
          ? { macho_container: "thin" }
          : options.universal.prepared
            ? {
                prepared_image: {
                  method: "fat32_thin_slice",
                  architecture_count: 1,
                  container_table_sha256: "b".repeat(64),
                  source_offset: slice.offset,
                  byte_length: slice.size,
                  cpu_type: 0x0100000c,
                  cpu_subtype: 0,
                },
              }
            : { macho_container: "fat32" },
      ),
    );
    return { client, path };
  };

  const encryptionNotes = async (
    image: Buffer,
    options: Parameters<typeof openEncrypted>[1] = {},
  ) => {
    const { client } = await openEncrypted(image, options);
    try {
      const result = await client.execute("list_documents", {});
      if (!result.ok) throw result.error;
      return result.value.limitations.join("\n");
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  };

  it("states ciphertext offsets but not addresses for REA's own image, whose load base is unverified", async () => {
    const notes = await encryptionNotes(encryptedMacho(1));
    expect(notes).toContain(
      "Bytes 16384-32768 (input file offsets, end exclusive) of the slice at offset 0 are ciphertext (cryptid 1);",
    );
    expect(notes).not.toContain("0x100004000");
    expect(notes).toContain(
      "Hopper loaded REA's thin image of this slice, but REA has not verified that Hopper maps it at the slice's declared addresses; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("leaves addresses unknown when configured loader arguments may rebase the image", async () => {
    const notes = await encryptionNotes(encryptedMacho(1), {
      loaderArgs: ["-l", "Mach-O", "--aarch64"],
    });
    expect(notes).toContain("are ciphertext (cryptid 1);");
    expect(notes).not.toContain("0x100004000");
    expect(notes).toContain(
      "Hopper loaded this image with configured loader arguments, which may rebase it; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("keeps encryption unknown when the source no longer matches its admitted digest", async () => {
    const notes = await encryptionNotes(encryptedMacho(1), {
      replaceAfterAdmission: true,
    });
    expect(notes).not.toContain("ciphertext (cryptid");
    expect(notes).toMatch(
      /Encryption status of the analyzed Mach-O slice is unknown: the selected input could not be read against its admitted digest \(Active Mach-O target digest changed: expected [0-9a-f]{64}, observed [0-9a-f]{64}\)\. Results may be derived from ciphertext\./u,
    );
  });

  it("adds no encryption limitation for an unencrypted slice", async () => {
    const notes = await encryptionNotes(encryptedMacho(0));
    expect(notes).not.toMatch(/ciphertext|Encryption status/u);
  });

  it("states container offsets but not addresses for the thin slice REA prepared from a universal file", async () => {
    const notes = await encryptionNotes(encryptedUniversalMacho(1), {
      universal: { prepared: true },
    });
    expect(notes).toContain(
      "Bytes 32768-49152 (input file offsets, end exclusive) of the slice at offset 16384 are ciphertext (cryptid 1);",
    );
    expect(notes).not.toContain("0x100004000");
    expect(notes).toContain(
      "Hopper loaded REA's thin image of this slice, but REA has not verified that Hopper maps it at the slice's declared addresses; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("leaves addresses unknown when Hopper selects the slice from the universal container", async () => {
    const notes = await encryptionNotes(encryptedUniversalMacho(1), {
      universal: { prepared: false },
    });
    expect(notes).toContain(
      "Bytes 32768-49152 (input file offsets, end exclusive) of the slice at offset 16384 are ciphertext (cryptid 1);",
    );
    expect(notes).not.toContain("0x100004000");
    expect(notes).toContain(
      "Hopper loaded the universal container and selected this slice itself; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("reports a cancelled encryption read with the descriptor cleanup it left, then releases it at close", async () => {
    const { client, path } = await openEncrypted(encryptedMacho(1));
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const fault = await cancelReadWithFailingClose(path, controller, reason);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const result = await client.execute(
      "list_documents",
      {},
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cleanupPrimary?.cause).toBe(reason);
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toContain(path);
    fault.release();
    expect(await client.close()).toMatchObject({ ok: true });
    expect(fault.state.closeAttempts).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
  });
  it("does not restart a stopped encryption read past the descriptor it failed to close", async () => {
    const { client, path } = await openEncrypted(encryptedMacho(1));
    const controller = new AbortController();
    const heldClose = createDeferred<undefined>();
    const fault = await cancelReadWithFailingClose(
      path,
      controller,
      new Error("caller cancelled"),
      { holdClose: heldClose.promise.then(() => undefined) },
    );
    let closed = false;
    const launched: Promise<unknown>[] = [];
    onTestFinished(async () => {
      heldClose.resolve(undefined);
      fault.release();
      await Promise.allSettled(launched);
      vi.restoreAllMocks();
      if (!closed) await client.close();
    });
    const joined = createDeferred<undefined>();
    const observe = MachoEncryptionObservation.prototype.observe;
    let observers = 0;
    vi.spyOn(
      MachoEncryptionObservation.prototype,
      "observe",
    ).mockImplementation(function (
      this: MachoEncryptionObservation,
      signal?: AbortSignal,
    ) {
      const waited = observe.call(this, signal);
      observers += 1;
      if (observers === 2) joined.resolve(undefined);
      return waited;
    });
    const first = client.execute(
      "list_documents",
      {},
      { signal: controller.signal },
    );
    launched.push(first);
    await awaitAcknowledgement(
      fault.closeStarted,
      first,
      "held descriptor close of the stopped read",
    );
    const second = client.execute("list_documents", {});
    launched.push(second);
    await awaitAcknowledgement(
      joined.promise,
      second,
      "second request reaching the encryption observer",
    );
    expect(fault.state.closeAttempts).toBe(1);
    heldClose.resolve(undefined);
    expect((await first).ok).toBe(false);
    const blocked = await second;
    if (blocked.ok)
      throw new Error("Expected the retained descriptor to block");
    expect(blocked.error.cleanupIncomplete).toBe(true);
    expect(fault.state.closeAttempts).toBe(2);
    fault.release();
    closed = true;
    expect(await client.close()).toMatchObject({ ok: true });
  });

  it("reports a cancelled encryption read whose descriptor closed with the caller's own reason", async () => {
    const { client, path } = await openEncrypted(encryptedMacho(1));
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const fault = await cancelReadWithFailingClose(path, controller, reason);
    fault.release();
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const result = await client.execute(
      "list_documents",
      {},
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.cleanupIncomplete).toBe(false);
    const retried = await client.execute("list_documents", {});
    if (!retried.ok) throw retried.error;
    expect(retried.value.limitations.join("\n")).toContain(
      "are ciphertext (cryptid 1);",
    );
    expect(await client.close()).toMatchObject({ ok: true });
  });
});
