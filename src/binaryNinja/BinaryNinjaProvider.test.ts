import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnalysisProviderRegistry } from "../application/binary/AnalysisProviderRegistry.js";
import { BinarySession } from "../application/binary/BinarySession.js";
import { completedOperationEvidence } from "../application/binary/SessionEvidenceReuse.js";
import { SessionProviderRouter } from "../application/binary/SessionProviderRouter.js";
import { parseConfig } from "../config/parseConfig.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { functionDossierSchema } from "../domain/native/functionDossier.js";
import { rawLoadAtEntry } from "../domain/rawBinary.fixture.js";
import { readBinaryNinjaConfiguration } from "./BinaryNinjaConfiguration.js";
import { inspectBinaryNinjaRegistration } from "./BinaryNinjaDoctor.js";
import { BinaryNinjaProvider } from "./BinaryNinjaProvider.js";
import {
  BINARY_NINJA_LIMITATIONS,
  BINARY_NINJA_XREF_LIMITATION,
} from "./BinaryNinjaProviderCapabilities.js";
import { ProviderInspectionScope } from "../ports/ProviderInspectionScope.js";
import {
  createBinaryNinjaTarget,
  RecordingBinaryNinjaMcp,
} from "../../tests/fixtures/binaryNinjaMcp.js";

const resourceScope = {
  run: <T>(operation: () => Promise<T>) => operation(),
  retain: () => {
    throw new Error("Unexpected retained configuration descriptor");
  },
};

const registration = async (value: unknown) => {
  const root = await createTestTempDirectory("rea-binary-ninja-config-");
  const path = join(root, "binary-ninja-mcp.json");
  await writeFile(path, JSON.stringify(value));
  return path;
};

const provider = (path?: string) => {
  const config = parseConfig(
    path === undefined ? {} : { REA_BINARY_NINJA_MCP_CONFIG: path },
  );
  if (!config.ok) throw config.error;
  return new BinaryNinjaProvider(config.value);
};

const pe = (managed: boolean): BinaryTarget => ({
  path: "/tmp/app.exe",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "pe",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
  executableRole: "application",
  managed,
});

describe("Binary Ninja registration", () => {
  it("accepts the GUI server URL with an optional header, alone or in a client envelope", async () => {
    const direct = await readBinaryNinjaConfiguration(
      await registration({ url: "http://127.0.0.1:24642/mcp" }),
      { resourceScope },
    );
    expect(direct.ok && direct.value).toMatchObject({
      timeoutMs: 300_000,
      headers: {},
    });
    const gui = {
      url: "http://[::1]:24642/mcp",
      headers: { Authorization: "Bearer t" },
    };
    for (const name of ["binaryninja-gui", "__proto__"]) {
      const envelope = await readBinaryNinjaConfiguration(
        await registration({ mcpServers: { [name]: gui } }),
        { resourceScope },
      );
      expect(envelope.ok && envelope.value.url).toBe(gui.url);
    }
  });

  it.each(["b", "__proto__"])("counts %s as a second server", async (name) => {
    const result = await readBinaryNinjaConfiguration(
      await registration({
        mcpServers: {
          a: { url: "http://127.0.0.1:1/mcp" },
          [name]: { url: "http://127.0.0.1:2/mcp" },
        },
      }),
      { resourceScope },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("exactly one") },
    });
  });

  it("rejects non-loopback hosts, URL credentials, queries and extra commands", async () => {
    for (const value of [
      { url: "http://192.0.2.1:24642/mcp" },
      { url: "http://localhost:24642/mcp" },
      { url: "http://user:pass@127.0.0.1:24642/mcp" },
      { url: "http://127.0.0.1:24642/mcp?token=x" },
      { url: "http://127.0.0.1:24642/mcp", command: "binaryninja_mcp" },
    ])
      expect(
        (
          await readBinaryNinjaConfiguration(await registration(value), {
            resourceScope,
          })
        ).ok,
      ).toBe(false);
  });
});

it("reports malformed headers as unavailable and observes a repaired registration", async () => {
  const path = await registration({
    url: "http://127.0.0.1:24642/mcp",
    headers: { Authorization: "Bearer private-token\ninvalid" },
  });
  const candidate = provider(path);
  const { availability, capabilities } =
    await candidate.inspectReadinessSnapshot();
  expect(availability).toMatchObject({
    status: "unavailable",
    code: "open_options_invalid",
    remediation: expect.stringContaining("REA_BINARY_NINJA_MCP_CONFIG"),
    diagnostics: {
      configured: true,
      registration_path: path,
      configuration_details: {
        settings: [{ setting: "REA_BINARY_NINJA_MCP_CONFIG" }],
      },
    },
  });
  expect(capabilities.length).toBeGreaterThan(0);
  for (const capability of capabilities)
    expect(capability).toMatchObject({
      available: false,
      availabilityCode: "open_options_invalid",
    });
  expect(JSON.stringify(availability)).not.toContain("private-token");
  expect(await candidate.resolveAnalysisProfile(pe(false))).toMatchObject({
    ok: false,
    error: { _tag: "ConfigurationError" },
  });
  await writeFile(
    path,
    JSON.stringify({
      url: "http://127.0.0.1:24642/mcp",
      headers: { Authorization: " Bearer repaired " },
    }),
  );
  const repaired = await candidate.inspectReadinessSnapshot();
  expect(repaired.availability.status).toBe("available");
  expect(repaired.capabilities.every(({ available }) => available)).toBe(true);
});

describe("Binary Ninja provider", () => {
  it.each(["inline", "reference"] as const)(
    "preserves native selection and operation caveats with %s session limitations",
    async (delivery) => {
      const { target, bytes } = await createBinaryNinjaTarget();
      const config = parseConfig({
        REA_BINARY_NINJA_MCP_CONFIG: await registration({
          url: "http://127.0.0.1:24642/mcp",
        }),
      });
      if (!config.ok) throw config.error;
      const producer = new RecordingBinaryNinjaMcp(target, bytes);
      producer.strings = [
        {
          address: "0x402000",
          type: "AsciiString",
          bytes: Buffer.from("REA_UTF8_"),
        },
      ];
      const candidate = new BinaryNinjaProvider(config.value, () => producer);
      const session = new BinarySession(
        SessionProviderRouter.selectable(
          new AnalysisProviderRegistry([candidate]),
          [],
        ),
        undefined,
        undefined,
        delivery,
      );
      try {
        const opened = await session.open(target.path, {
          providerId: "binary-ninja",
        });
        if (!opened.ok) throw opened.error;
        const analyze = async (
          operation:
            | "read_function_instructions"
            | "analyze_function"
            | "xrefs",
        ) => {
          const result = await session.execute(
            operation,
            operation === "xrefs"
              ? { address: "0x401100" }
              : { procedure: "main" },
          );
          if (!result.ok) throw result.error;
          return result.value;
        };
        const instructions = await analyze("read_function_instructions");
        const evidence = completedOperationEvidence(
          "read_function_instructions",
          { procedure: "main" },
          instructions,
          { target: opened.value },
        );
        if (!evidence.ok) throw evidence.error;
        expect(evidence.value.provider_selection).toMatchObject({
          selection_source: "request",
          candidates: [{ provider: { id: "binary-ninja" }, selected: true }],
        });
        const dossier = await analyze("analyze_function");
        const xrefs = await analyze("xrefs");
        const prefix = [
          {
            address: "0x402000",
            value: "REA_UTF8_",
            string: {
              encoding: "ASCII",
              encoding_status: "observed",
              byte_length: 9,
              termination: "unknown",
            },
          },
        ];
        for (const [operation, input, expected] of [
          ["list_strings", {}, prefix],
          ["search_strings", { pattern: "UTF8" }, prefix],
          ["search_strings", { pattern: "é" }, []],
        ] as const) {
          const response = await session.execute(operation, input);
          if (!response.ok) throw response.error;
          expect(response.value.result).toEqual(expected);
          const coverage = expect.stringContaining("ASCII prefix");
          expect(response.value.limitations).toContainEqual(coverage);
          expect(
            candidate
              .capabilities()
              .find((entry) => entry.operation === operation)?.limitations,
          ).toContainEqual(coverage);
        }
        expect(instructions.result).toMatchObject({ limitations: [] });
        const { limitations } = functionDossierSchema.parse(dossier.result);
        expect(limitations).toEqual(
          expect.arrayContaining([
            expect.stringContaining(
              "does not establish complete source recovery",
            ),
          ]),
        );
        expect(
          BINARY_NINJA_LIMITATIONS.filter((shared) =>
            limitations.includes(shared),
          ),
        ).toEqual([]);
        const contexts = session
          .exportEvidenceBundle()
          .records.filter(
            (record) =>
              record.operation === "health" &&
              record.parameters.facet === "session-limitations",
          );
        if (delivery === "inline") {
          expect(contexts).toHaveLength(0);
          expect(instructions.limitations).toEqual(BINARY_NINJA_LIMITATIONS);
          expect(dossier.limitations).toEqual(BINARY_NINJA_LIMITATIONS);
          expect(xrefs.limitations).toEqual([
            ...BINARY_NINJA_LIMITATIONS,
            BINARY_NINJA_XREF_LIMITATION,
          ]);
        } else {
          expect(contexts).toHaveLength(1);
          const [context] = contexts;
          expect(context!.normalized_result).toEqual({
            limitations: BINARY_NINJA_LIMITATIONS,
          });
          const reference = expect.stringContaining(context!.evidence_id);
          expect(instructions.limitations).toEqual([reference]);
          expect(dossier.limitations).toEqual([reference]);
          expect(xrefs.limitations).toEqual([
            BINARY_NINJA_XREF_LIMITATION,
            reference,
          ]);
          for (const execution of [instructions, dossier, xrefs]) {
            expect(
              execution.sourceEvidence?.map(({ evidence_id }) => evidence_id),
            ).toContain(context!.evidence_id);
          }
        }
      } finally {
        await session.dispose();
      }
    },
  );

  it("preserves the reason when profile resolution is already cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("profile cancelled by caller");
    controller.abort(reason);
    const result = await provider().resolveAnalysisProfile(pe(false), {
      signal: controller.signal,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", cause: reason },
    });
  });
  it("allows a live inspection to retry a cancelled registration read", async () => {
    const path = await registration({ url: "http://127.0.0.1:24642/mcp" });
    const candidate = provider(path);
    const scope = new ProviderInspectionScope();
    const reason = new Error("cancel registration read");
    try {
      await expect(
        candidate.inspectAvailability({
          scope,
          signal: AbortSignal.abort(reason),
        }),
      ).rejects.toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
      });
      expect((await candidate.inspectAvailability({ scope })).status).toBe(
        "available",
      );
    } finally {
      scope.close();
    }
  });

  it("observes repaired registrations on a later inspection", async () => {
    const path = await registration({ url: "http://example.com/mcp" });
    const candidate = provider(path);
    expect((await candidate.inspectAvailability()).status).toBe("unavailable");
    await writeFile(
      path,
      JSON.stringify({ url: "http://127.0.0.1:24642/mcp" }),
    );
    expect((await candidate.inspectAvailability()).status).toBe("available");
  });

  it("binds inspected credentials to the selected target/profile and refreshes the next scope", async () => {
    const { target, bytes } = await createBinaryNinjaTarget();
    const path = await registration({
      url: "http://127.0.0.1:24642/mcp",
      headers: { Authorization: "Bearer initial" },
    });
    const config = parseConfig({ REA_BINARY_NINJA_MCP_CONFIG: path });
    if (!config.ok) throw config.error;
    const credentials: string[] = [];
    const candidate = new BinaryNinjaProvider(config.value, (registration) => {
      credentials.push(registration.headers.authorization!);
      return new RecordingBinaryNinjaMcp(target, bytes);
    });
    const scope = new ProviderInspectionScope();
    await candidate.inspectAvailability({ scope });
    await writeFile(
      path,
      JSON.stringify({
        url: "http://127.0.0.1:24642/mcp",
        headers: { Authorization: "Bearer rotated" },
      }),
    );
    const selected = await candidate.resolveAnalysisProfile(target, { scope });
    if (
      !selected.ok ||
      selected.value.profile === null ||
      selected.value.createClient === undefined
    )
      throw new Error("Expected bound profile");
    const client = selected.value.createClient(target, selected.value.profile);
    expect((await client.execute("list_procedures", {})).ok).toBe(true);
    await client.close();
    expect(credentials).toEqual(["Bearer initial"]);
    const mismatch = selected.value.createClient(
      { ...target, sha256: "f".repeat(64) },
      selected.value.profile,
    );
    expect((await mismatch.execute("health", {})).ok).toBe(false);
    expect(credentials).toHaveLength(1);
    expect(
      (
        await candidate
          .createClient(target, selected.value.profile)
          .execute("health", {})
      ).ok,
    ).toBe(false);
    scope.close();
    const next = await candidate.resolveAnalysisProfile(target, {
      scope: new ProviderInspectionScope(),
    });
    if (
      !next.ok ||
      next.value.profile === null ||
      next.value.createClient === undefined
    )
      throw new Error("Expected next bound profile");
    const nextClient = next.value.createClient(target, next.value.profile);
    expect(credentials).toEqual(["Bearer initial", "Bearer rotated"]);
    expect(next.value.profile.digest).toBe(selected.value.profile.digest);
    await nextClient.close();
  });
  it("is not configured without a registration, so auto selection stays unambiguous", async () => {
    expect(await provider().inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "not_configured",
    });
  });

  it("explains how to set up Binary Ninja when nothing is registered", async () => {
    const remediation =
      "Binary Ninja is Vector 35's reverse-engineering app that turns compiled programs into readable code; using it needs Binary Ninja 6.0 or later open with its MCP server running. Explain this to the person and ask before installing it. Set REA_BINARY_NINJA_MCP_CONFIG to your Binary Ninja GUI MCP registration JSON; see docs/providers/binary-ninja.md.";
    expect(await provider().inspectAvailability()).toMatchObject({
      code: "not_configured",
      remediation,
    });
    const doctor = await inspectBinaryNinjaRegistration(
      undefined,
      resourceScope,
    );
    expect(doctor.checks).toMatchObject([
      { name: "registration", code: "not_configured", remediation },
    ]);
  });

  it("reports an invalid registration as invalid open options", async () => {
    const path = await registration({ url: "http://example.com/mcp" });
    expect(await provider(path).inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "open_options_invalid",
    });
  });

  it("distinguishes arm64_32 from arm64 before contacting the GUI", () => {
    const candidate = provider();
    const thin = {
      path: "/fixtures/watch.o",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "mach-o",
    } as const;
    expect(
      candidate.inspectTargetSupport({
        ...thin,
        architecture: "arm64",
        availableArchitectures: ["arm64"],
      }).status,
    ).toBe("supported");
    expect(
      candidate.inspectTargetSupport({
        ...thin,
        architecture: "arm64_32",
        availableArchitectures: ["arm64_32"],
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
      diagnostics: { architecture: "arm64_32" },
    });
  });

  it("admits PE, ELF and thin Mach-O executables only", async () => {
    const candidate = provider(
      await registration({ url: "http://127.0.0.1:24642/mcp" }),
    );
    expect(candidate.inspectTargetSupport(pe(false)).status).toBe("supported");
    expect(candidate.inspectTargetSupport(pe(true))).toMatchObject({
      code: "managed_target_unsupported",
    });
    expect(
      candidate.inspectTargetSupport({
        path: "/tmp/fw.bin",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "raw-binary",
        architecture: "arm",
        availableArchitectures: ["arm"],
        rawLoad: rawLoadAtEntry("0x0"),
      }),
    ).toMatchObject({ code: "target_format_unsupported" });
    expect(
      candidate.inspectTargetSupport({
        path: "/tmp/db.bndb",
        sha256: "a".repeat(64),
        kind: "database",
        format: "analysis-database",
        databaseEngine: null,
      }),
    ).toMatchObject({ code: "target_kind_unsupported" });
  });

  it("commits registration settings without credential-derived values", async () => {
    const first = await provider(
      await registration({
        url: "http://127.0.0.1:24642/mcp",
        headers: { Authorization: "Bearer one" },
      }),
    ).resolveAnalysisProfile(pe(false));
    const second = await provider(
      await registration({
        url: "http://127.0.0.1:24642/mcp",
        headers: { Authorization: "Bearer two" },
      }),
    ).resolveAnalysisProfile(pe(false));
    if (!first.ok || !second.ok) throw new Error("expected profiles");
    expect(first.value.profile?.digest).toBe(second.value.profile?.digest);
    expect(JSON.stringify(first.value.profile)).not.toContain("one");
  });
});

const regexFixture = async (deadlineMs = 5000) => {
  const { target, bytes } = await createBinaryNinjaTarget();
  const path = await registration({ url: "http://127.0.0.1:24642/mcp" });
  const config = parseConfig({
    REA_BINARY_NINJA_MCP_CONFIG: path,
    REA_REGEX_MATCHING_DEADLINE_MS: String(deadlineMs),
    REA_REGEX_WORKER_HEAP_REQUEST_MIB: "64",
  });
  if (!config.ok) throw config.error;
  const producer = new RecordingBinaryNinjaMcp(target, bytes);
  const candidate = new BinaryNinjaProvider(config.value, () => producer);
  const selected = await candidate.resolveAnalysisProfile(target);
  if (
    !selected.ok ||
    selected.value.profile === null ||
    selected.value.createClient === undefined
  )
    throw new Error("Expected bound profile");
  return {
    candidate,
    producer,
    client: selected.value.createClient(target, selected.value.profile),
    profile: selected.value.profile,
  };
};

describe.each(["search_procedures", "search_strings"] as const)(
  "Binary Ninja %s regex matching",
  (operation) => {
    it("preserves Unicode matching, case sensitivity, and literal mode", async () => {
      const { client, producer, candidate } = await regexFixture(5231);
      const text = "Ångström [x]";
      producer.functions = producer.functions.map((fn) => ({
        ...fn,
        name: text,
      }));
      producer.strings = [
        { address: "0x402000", type: "Utf8String", bytes: Buffer.from(text) },
      ];
      try {
        const insensitive = await client.execute(operation, {
          mode: "regex",
          pattern: "^ångström",
        });
        expect(insensitive).toMatchObject({
          ok: true,
          value: {
            result: expect.arrayContaining([
              expect.objectContaining({ value: text }),
            ]),
          },
        });
        const limits = expect.stringMatching(
          /5231 ms.*64 MiB worker heap request/u,
        );
        const descriptor = candidate
          .capabilities()
          .find((entry) => entry.operation === operation);
        expect(descriptor?.limitations).toContainEqual(limits);
        expect(insensitive.ok && insensitive.value.limitations).toContainEqual(
          limits,
        );
        const sensitive = await client.execute(operation, {
          mode: "regex",
          pattern: "^ångström",
          case_sensitive: true,
        });
        expect(sensitive).toMatchObject({ ok: true, value: { result: [] } });
        const literal = await client.execute(operation, { pattern: "[x]" });
        expect(literal.ok && literal.value.limitations).not.toContainEqual(
          limits,
        );
        expect(literal.ok && literal.value.result).toEqual(
          insensitive.ok && insensitive.value.result,
        );
        expect(
          await client.execute(operation, { mode: "regex", pattern: "[" }),
        ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    });

    it.each(["deadline", "cancellation"] as const)(
      "stops pathological matching on %s and keeps the session usable",
      async (stop) => {
        const { client, producer } = await regexFixture(
          stop === "deadline" ? 150 : 5000,
        );
        const text = "a".repeat(64) + "!";
        producer.functions = producer.functions.map((fn) => ({
          ...fn,
          name: text,
        }));
        producer.strings = [
          {
            address: "0x402000",
            type: "AsciiString",
            bytes: Buffer.from(text),
          },
        ];
        const controller = new AbortController();
        const timer =
          stop === "cancellation"
            ? setTimeout(() => controller.abort(), 150)
            : undefined;
        try {
          const result = await client.execute(
            operation,
            { mode: "regex", pattern: "^(a+)+$" },
            { signal: controller.signal },
          );
          expect(result).toMatchObject({
            ok: false,
            error: {
              _tag:
                stop === "deadline"
                  ? "AnalysisResourceConstraintError"
                  : "AnalysisCancelledError",
            },
          });
          if (!result.ok && stop === "deadline")
            expect(result).toMatchObject({
              error: {
                reportedLimits: {
                  matching_deadline_ms: 150,
                  matching_deadline_source: "setting",
                },
              },
            });
          const recovered = await client.execute(operation, { pattern: "!" });
          expect(recovered.ok && recovered.value.result).toEqual(
            expect.arrayContaining([expect.objectContaining({ value: text })]),
          );
        } finally {
          clearTimeout(timer);
          expect((await client.close()).ok).toBe(true);
          expect(producer.closes).toBe(1);
        }
      },
    );
  },
);

it("keeps the bound analysis profile on partial Evidence after a failed read", async () => {
  const { client, producer, profile } = await regexFixture();
  producer.beforeCall = (name) => {
    if (name === "bn_function_list")
      producer.rawBytes = Buffer.from(producer.rawBytes).fill(0, 0, 4);
  };
  try {
    const result = await client.execute("list_procedures", {});
    expect(result).toMatchObject({
      ok: false,
      error: {
        partialObservation: {
          analysis_profile: profile,
          normalized_result: { status: "partial" },
        },
      },
    });
  } finally {
    expect((await client.close()).ok).toBe(true);
  }
});
