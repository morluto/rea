import { gamecubeDolTargetFixture } from "../domain/gamecubeDol.fixture.js";
import { espAppTargetFixture } from "../domain/espAppTarget.fixture.js";
import { AnalysisSettings } from "../application/AnalysisSettings.js";
import { runtimeAnalysisConfig } from "../config/runtimeAnalysisSettings.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

import { parseConfig } from "../config/parseConfig.js";
import {
  BINARY_ARCHITECTURES,
  type BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import {
  RecordingIdaMcp,
  createIdaTarget,
} from "../../tests/fixtures/idaMcp.js";
import { inspectIdaRegistration } from "./IdaDoctor.js";
import { IdaProvider } from "./IdaProvider.js";
import { IDA_NOT_CONFIGURED_REMEDIATION } from "./IdaConfiguration.js";
import { rawLoadAtEntry } from "../domain/rawBinary.fixture.js";

it.each([
  { state: "unconfigured", selected: false, content: undefined },
  { state: "missing", selected: true, content: undefined },
  { state: "malformed", selected: true, content: "{" },
  { state: "invalid", selected: true, content: "{}" },
])(
  "preserves the owning registration setting and selection for $state IDA readiness",
  async ({ selected, content }) => {
    const root = await createTestTempDirectory("rea-ida-recovery-");
    const path = join(root, "registration.json");
    if (content !== undefined) await writeFile(path, content);
    const config = parseConfig(selected ? { REA_IDA_MCP_CONFIG: path } : {});
    if (!config.ok) throw config.error;
    const connect = vi.fn(() => {
      throw new Error("Readiness must not connect to IDA");
    });
    const provider = new IdaProvider(config.value, {}, connect);
    try {
      const snapshot = await provider.inspectReadinessSnapshot();
      expect(snapshot.availability).toMatchObject({
        status: "unavailable",
        code: selected ? "open_options_invalid" : "not_configured",
        reason: expect.stringContaining("REA_IDA_MCP_CONFIG"),
        remediation: expect.stringContaining("REA_IDA_MCP_CONFIG"),
        diagnostics: {
          configured: selected,
          registration_path: selected ? path : null,
          live_connection_probed: false,
          configuration_details: {
            settings: [
              { setting: "REA_IDA_MCP_CONFIG", constraint: expect.any(String) },
            ],
          },
        },
      });
      expect(snapshot.availability.diagnostics).not.toHaveProperty(
        "configuration_remediation",
      );
      if (!selected && snapshot.availability.status === "unavailable")
        expect(snapshot.availability.remediation).toBe(
          IDA_NOT_CONFIGURED_REMEDIATION,
        );
      if (selected && snapshot.availability.status === "unavailable") {
        const doctor = await inspectIdaRegistration(path, {
          retain: () => undefined,
          run: (operation) => operation(),
        });
        expect(
          doctor.checks.find(({ name }) => name === "registration"),
        ).toMatchObject({
          ok: false,
          remediation: snapshot.availability.remediation,
        });
      }
      expect(connect).not.toHaveBeenCalled();
    } finally {
      const closed = await provider.closeOwnedResources();
      if (!closed.ok) throw closed.error;
    }
  },
);

it("refuses every entry point while its launch setting is invalid", async () => {
  const config = parseConfig({ REA_IDA_MCP_CONFIG: "relative.json" });
  if (!config.ok) throw config.error;
  const provider = new IdaProvider(config.value, {}, () => {
    throw new Error("a refused provider must not connect to IDA");
  });
  const { availability, capabilities } =
    await provider.inspectReadinessSnapshot();
  expect(availability).toMatchObject({
    status: "unavailable",
    code: "open_options_invalid",
    reason: expect.stringContaining("REA_IDA_MCP_CONFIG"),
    remediation: expect.stringContaining("restart REA"),
    diagnostics: { configured: true, registration_path: null },
  });
  expect(capabilities.some(({ available }) => available)).toBe(false);
  const { root, target } = await createIdaTarget();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const profile = await provider.resolveAnalysisProfile(target);
  if (profile.ok) throw new Error("Expected a configuration refusal");
  expect(profile.error).toMatchObject({
    settings: [
      {
        setting: "REA_IDA_MCP_CONFIG",
        constraint: "REA_IDA_MCP_CONFIG must be absolute",
      },
    ],
  });
});

it("keeps a selected valid registration distinct from a live IDA connection", async () => {
  const root = await createTestTempDirectory("rea-ida-configured-");
  const path = join(root, "registration.json");
  await writeFile(
    path,
    JSON.stringify({
      mode: "attached",
      url: "http://127.0.0.1:13337/mcp",
      protocol: "native",
    }),
  );
  const config = parseConfig({ REA_IDA_MCP_CONFIG: path });
  if (!config.ok) throw config.error;
  const connect = vi.fn(() => {
    throw new Error("Readiness must not connect to IDA");
  });
  const provider = new IdaProvider(config.value, {}, connect);
  try {
    expect(await provider.inspectAvailability()).toMatchObject({
      status: "available",
      diagnostics: {
        configured: true,
        registration_path: path,
        live_connection_probed: false,
      },
    });
    expect(connect).not.toHaveBeenCalled();
  } finally {
    const closed = await provider.closeOwnedResources();
    if (!closed.ok) throw closed.error;
  }
});

it.each(["missing", "file", "directory", "omitted"] as const)(
  "reports headless workspace readiness without launching IDA: %s",
  async (kind) => {
    const root = await createTestTempDirectory("rea-ida-discovery-workspace-");
    const workspace = join(root, "workspace");
    if (kind === "file") await writeFile(workspace, "caller data");
    if (kind === "directory") await mkdir(workspace);
    const registration = join(root, "registration.json");
    await writeFile(
      registration,
      JSON.stringify({
        mode: "headless",
        command: "must-not-launch",
        ...(kind === "omitted" ? {} : { workspaceRoot: workspace }),
      }),
    );
    const config = parseConfig({ REA_IDA_MCP_CONFIG: registration });
    if (!config.ok) throw config.error;
    const connect = vi.fn(() => {
      throw new Error("Readiness must not connect to IDA");
    });
    const provider = new IdaProvider(config.value, {}, connect);
    const before = (await readdir(root)).sort();
    try {
      const snapshot = await provider.inspectReadinessSnapshot();
      if (kind === "missing" || kind === "file") {
        expect(snapshot.availability).toMatchObject({
          status: "unavailable",
          code: "open_options_invalid",
          reason: expect.stringContaining(workspace),
          remediation: expect.stringContaining("workspaceRoot"),
          diagnostics: {
            workspace_root: workspace,
            live_connection_probed: false,
          },
        });
        expect(snapshot.capabilities.every(({ available }) => !available)).toBe(
          true,
        );
        expect(
          snapshot.capabilities.find(
            ({ operation }) => operation === "procedure_pseudo_code",
          ),
        ).toMatchObject({
          remediation: expect.stringContaining("workspaceRoot"),
        });
        expect(
          snapshot.capabilities.find(
            ({ operation }) => operation === "procedure_callers",
          )?.reason,
        ).toContain("direct call edges");
      } else expect(snapshot.availability.status).toBe("available");
      const doctor = await inspectIdaRegistration(registration, {
        retain: () => undefined,
        run: (operation) => operation(),
      });
      expect(doctor.available).toBe(
        snapshot.availability.status === "available",
      );
      const workspaceCheck = doctor.checks.find(
        ({ name }) => name === "private_workspace",
      );
      if (snapshot.availability.status === "unavailable")
        expect(workspaceCheck).toMatchObject({
          ok: false,
          detail: snapshot.availability.reason,
          remediation: snapshot.availability.remediation,
        });
      else expect(workspaceCheck).toMatchObject({ ok: true });
      expect((await readdir(root)).sort()).toEqual(before);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      const closed = await provider.closeOwnedResources();
      if (!closed.ok) throw closed.error;
    }
  },
);

describe("IDA provider target support", () => {
  it("preserves the ESP app slot when refusing it before IDA setup", async () => {
    const config = parseConfig({});
    if (!config.ok) throw config.error;
    const provider = new IdaProvider(config.value, {});
    const target = espAppTargetFixture("ota_0");
    const support = provider.inspectTargetSupport(target);
    expect(support).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      reason: expect.stringContaining('open_binary with provider_id "ghidra"'),
      diagnostics: {
        selection: { occurrence_id: target.espApp.occurrence_id },
      },
    });
    expect(await provider.resolveAnalysisProfile(target)).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        remediationAction: expect.stringContaining(target.espApp.occurrence_id),
      },
    });
  });

  it("declines caller-selected gamecube-dol targets", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new IdaProvider(config.value, {});
    expect(
      provider.inspectTargetSupport(gamecubeDolTargetFixture()),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      reason: expect.stringContaining("DOL"),
    });
  });
  it("declines headerless raw-binary targets", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new IdaProvider(config.value, {});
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
  it("declines Hexagon targets with a Ghidra-directed reason", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new IdaProvider(config.value, {});
    const support = provider.inspectTargetSupport({
      path: "/tmp/chre_pal.so",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "elf",
      architecture: "hexagon",
      availableArchitectures: ["hexagon"],
    });
    expect(support).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
    });
    expect(support.reason).toContain("hexagon");
    expect(support.reason).toContain("Ghidra");
  });
  it("admits only the families IDA admits today, so new families stay refused", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new IdaProvider(config.value, {});
    const admitted: readonly string[] = ["x86", "x86_64", "arm", "arm64"];
    for (const architecture of BINARY_ARCHITECTURES) {
      const support = provider.inspectTargetSupport({
        path: "/tmp/fixture.elf",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "elf",
        architecture,
        availableArchitectures: [architecture],
      } as BinaryTarget);
      expect(support, architecture).toMatchObject(
        admitted.includes(architecture)
          ? { status: "supported" }
          : {
              status: "unsupported",
              code: "architecture_unsupported",
              reason: expect.stringContaining(architecture),
            },
      );
    }
  });
  it("declines thin arm64_32 Mach-O targets without a verified lane", () => {
    const config = parseConfig({});
    if (!config.ok) throw new Error("expected valid configuration");
    const provider = new IdaProvider(config.value, {});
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

it.each(["http", "stdio"] as const)(
  "excludes declared %s credentials from profile identity while binding fresh clients to their selected values",
  async (transport) => {
    const { root, target } = await createIdaTarget();
    const path = join(root, "credential-registration.json");
    const config = parseConfig({ REA_IDA_MCP_CONFIG: path });
    if (!config.ok) throw config.error;
    const selected: string[] = [];
    const provider = new IdaProvider(config.value, {}, (registration) => {
      selected.push(
        "headers" in registration
          ? registration.headers.Authorization!
          : registration.env.PRIVATE_VALUE!,
      );
      return new RecordingIdaMcp(target, "attached");
    });
    const profiles: string[] = [];
    try {
      for (const token of ["first credential", "second credential"]) {
        await writeFile(
          path,
          JSON.stringify(
            transport === "http"
              ? {
                  url: "http://127.0.0.1:8745/mcp",
                  protocol: "native",
                  headers: { Authorization: token, "X-Input": "retained" },
                }
              : {
                  command: "fixture",
                  protocol: "native",
                  env: { PRIVATE_VALUE: token, IDADIR: "/fixture/ida" },
                  sensitive: { env: ["PRIVATE_VALUE"] },
                },
          ),
        );
        const resolved = await provider.resolveAnalysisProfile(target);
        if (!resolved.ok) throw resolved.error;
        if (
          resolved.value.profile === null ||
          resolved.value.createClient === undefined
        )
          throw new Error("Expected a bound profile");
        profiles.push(resolved.value.profile.digest);
        const client = resolved.value.createClient(
          target,
          resolved.value.profile,
        );
        await client.close();
      }
      expect(profiles[0]).toBe(profiles[1]);
      expect(selected).toEqual(["first credential", "second credential"]);
      await writeFile(
        path,
        JSON.stringify(
          transport === "http"
            ? {
                url: "http://127.0.0.1:8745/mcp",
                protocol: "native",
                headers: {
                  Authorization: "second credential",
                  "X-Input": "changed input",
                },
              }
            : {
                command: "fixture",
                protocol: "native",
                env: {
                  PRIVATE_VALUE: "second credential",
                  IDADIR: "/changed/ida",
                },
                sensitive: { env: ["PRIVATE_VALUE"] },
              },
        ),
      );
      const changed = await provider.resolveAnalysisProfile(target);
      if (!changed.ok) throw changed.error;
      expect(changed.value.profile?.digest).toEqual(expect.any(String));
      expect(changed.value.profile?.digest).not.toBe(profiles[0]);
    } finally {
      await provider.closeOwnedResources();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("applies runtime regex budgets through a bound IDA client and recovers in the same session", async () => {
  const { root, target } = await createIdaTarget();
  const path = join(root, "registration.json");
  let client: import("../ports/AnalysisProvider.js").AnalysisClient | undefined;
  let provider: IdaProvider | undefined;
  try {
    await writeFile(
      path,
      JSON.stringify({
        mode: "attached",
        url: "http://127.0.0.1:13337/mcp",
        protocol: "native",
      }),
    );
    const parsed = parseConfig({ REA_IDA_MCP_CONFIG: path });
    if (!parsed.ok) throw parsed.error;
    const settings = new AnalysisSettings({});
    const producer = new RecordingIdaMcp(target, "attached");
    const value = "a".repeat(40) + "!";
    producer.overrideCall = (name) =>
      name === "find_regex"
        ? {
            matches: [{ addr: "0x3000", string: value }],
            cursor: { done: true },
          }
        : undefined;
    provider = new IdaProvider(
      runtimeAnalysisConfig(parsed.value, settings.read),
      {},
      () => producer,
    );
    const resolved = await provider.resolveAnalysisProfile(target);
    if (!resolved.ok) throw resolved.error;
    if (!resolved.value.createClient || !resolved.value.profile)
      throw new Error("Expected bound IDA client");
    client = resolved.value.createClient(target, resolved.value.profile);
    expect(
      settings.update({
        changes: [
          { setting: "regex.matching_deadline_ms", action: "set", value: 100 },
          {
            setting: "regex.worker_heap_request_mib",
            action: "set",
            value: 256,
          },
        ],
      }).ok,
    ).toBe(true);
    const failed = await settings.run(() =>
      client!.execute("search_strings", { pattern: "^(a+)+$", mode: "regex" }),
    );
    expect(failed).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        operation: "search_strings",
        resource: "cpu",
        reportedLimits: {
          matching_deadline_ms: 100,
          matching_deadline_source: "runtime",
        },
        limit: {
          setting: "regex.matching_deadline_ms",
          effective_value: 100,
          source: "runtime",
        },
      },
    });
    const capabilities = provider
      .capabilities()
      .find(({ operation }) => operation === "search_strings");
    expect(capabilities?.limitations).toContainEqual(
      expect.stringMatching(
        /100 ms matching deadline \(source runtime\).*256 MiB worker heap request \(source runtime\).*update_analysis_settings/iu,
      ),
    );
    settings.update({
      changes: [
        { setting: "regex.matching_deadline_ms", action: "set", value: 10000 },
      ],
    });
    const recovered = await settings.run(() =>
      client!.execute("search_strings", { pattern: "!$", mode: "regex" }),
    );
    expect(recovered.ok && recovered.value.result).toEqual([
      expect.objectContaining({ address: "0x3000", value }),
    ]);
    if (recovered.ok) {
      expect(recovered.value.limitations).toContainEqual(
        expect.stringMatching(
          /10000 ms matching deadline \(source runtime\).*256 MiB worker heap request \(source runtime\).*update_analysis_settings/iu,
        ),
      );
    }
  } finally {
    await client?.close();
    await provider?.closeOwnedResources();
    await rm(root, { recursive: true, force: true });
  }
});
