import {
  addresses,
  tsharkProducer as fixture,
} from "../../support/process/tsharkProducer.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { packetFieldsCatalogSchema } from "../../../src/domain/captures/packetFields.js";
import { it, expect } from "vitest";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { TsharkCaptureProvider } from "../../../src/captures/TsharkCaptureProvider.js";
import { PacketCaptureService } from "../../../src/application/captures/PacketCaptureService.js";
import { packetCaptureSchema } from "../../../src/domain/captures/packetCapture.js";
import { registerCaptureCommands } from "../../../src/cli/captureCommands.js";
import { silentLogger } from "../../../src/logger.js";
import { analysisErrorRemediationAction } from "../../../src/domain/analysisErrorPresentation.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import type { Result } from "../../../src/domain/result.js";
import {
  expectResultError,
  expectResultValue,
} from "../../support/expectResultValue.js";

const captureReport = (result: Result<Evidence, unknown>) =>
  packetCaptureSchema.parse(expectResultValue(result).normalized_result);

const captureCli = async (
  service: PacketCaptureService,
  args: readonly string[],
): Promise<string> => {
  const cli = createCommandCli();
  registerCaptureCommands(cli, silentLogger, {}, service);
  return (await serveInProcessCli(cli, args)).stdout;
};

it.each(
  ["invalid-stdout", "invalid-stderr"].flatMap((mode) =>
    [false, true].map((discovery) => ({ mode, discovery })),
  ),
)(
  "rejects lossy producer text before Evidence (mode: $mode; glossary: $discovery)",
  async ({ mode, discovery }) => {
    const f = await fixture(mode);
    const result = discovery
      ? await f.service.inspectFields({})
      : await f.service.inspect({ path: f.path, fields: ["observed"] });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisOutputError",
        operation: discovery
          ? "inspect_packet_fields"
          : "inspect_packet_capture",
        diagnostics: { invalid_utf8_streams: [mode.slice("invalid-".length)] },
        capturedOutput: {
          [mode.slice("invalid-".length)]: expect.stringContaining("�"),
        },
      },
    });
    if (result.ok) throw new Error("Expected malformed producer text refusal");
    expect(result.error.partialObservation).toBeUndefined();
    expect(await f.workspaces()).toEqual([]);
  },
);

it("preserves a valid replacement character in packet values and glossary names", async () => {
  const f = await fixture("replacement");
  const capture = await f.service.inspect({
    path: f.path,
    fields: ["observed"],
  });
  if (!capture.ok) throw capture.error;
  expect(capture.value.normalized_result).toMatchObject({
    packets: [{ observed: ["�"] }],
  });
  const glossary = await f.service.inspectFields({});
  if (!glossary.ok) throw glossary.error;
  expect(glossary.value.normalized_result).toMatchObject({
    records: [{ name: "�" }],
  });
});

it("recovers the same capture with CLI producer budgets and retains a tighter inherited file limit", async () => {
  const f = await fixture();
  const refused = await f.service.inspect({
    path: f.path,
    fields: ["ip.addr"],
    producer_limits: { input_bytes: 13 },
  });
  expect(refused).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError" },
  });
  if (refused.ok) throw new Error("Expected input-budget refusal");
  expect(projectAnalysisError(refused.error).details?.limit).toEqual({
    control_kind: "parameter",
    parameter: "producer_limits.input_bytes",
    effective_value: 13,
    unit: "bytes",
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 32 * 1024 * 1024,
    applies_at: "next_call",
    required_value: (await stat(f.path)).size,
  });
  expect(analysisErrorRemediationAction(refused.error)).toContain(
    "producer_limits.input_bytes",
  );
  const stdout = await captureCli(f.service, [
    "inspect-packet-capture",
    f.path,
    "--fields",
    "ip.addr",
    "--producer-limits",
    JSON.stringify({
      input_bytes: 15,
      output_bytes: 1024,
      command_timeout_ms: 1000,
      address_space_bytes: 2147483648,
      file_bytes: 2097152,
      cpu_seconds: 45,
    }),
    "--format",
    "json",
  ]);
  const report = packetCaptureSchema.parse(
    parseEvidence(JSON.parse(stdout)).normalized_result,
  );
  expect(report.packets).toHaveLength(1);
  expect(report.limits).toEqual({
    input_bytes: 15,
    output_bytes: 1024,
    command_timeout_ms: 1000,
    address_space_bytes: 2147483648,
    file_bytes: 1048576,
    cpu_seconds: 45,
  });
  expect(report.resource_limiter.arguments).toContain("--cpu=45:45");
});

it("pages matching observations without changing dissection scope or frame identities", async () => {
  const f = await fixture("many");
  const input = { path: f.path, fields: ["ip.addr"] };
  for (const [options, first, count] of [
    [{}, 1, 50],
    [{ match_offset: 50, match_limit: 30 }, 51, 30],
    [{ match_limit: null }, 1, 90],
    [{ match_offset: 100 }, undefined, 0],
  ] as const) {
    const result = await f.service.inspect({ ...input, ...options });
    const report = captureReport(result);
    expect(report.packets).toHaveLength(count);
    expect(report.packets[0]?.["frame.number"][0]).toBe(
      first === undefined ? undefined : String(first),
    );
    expect(report.output_window.matching_packets).toBe(90);
    expect(report.output_window.returned_packets).toBe(count);
    expect(report.read_scope).toBe("to-eof");
    expect(report.tool.arguments).not.toContain("-c");
  }
});

it("refuses producer frames outside the selected input read scope before paging", async () => {
  const f = await fixture("many");
  const request = { path: f.path, fields: ["ip.addr"], match_limit: 1 };
  expect(
    await f.service.inspect({ ...request, packet_limit: 10 }),
  ).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError", operation: "inspect_packet_capture" },
  });
  const admitted = await f.service.inspect({ ...request, packet_limit: 90 });
  const report = captureReport(admitted);
  expect(report.output_window).toEqual({
    matching_packets: 90,
    returned_packets: 1,
    has_more: true,
  });
  expect(report.packets[0]?.["frame.number"]).toEqual(["1"]);
});

it("returns canonical alias output through the public packet-capture CLI", async () => {
  const f = await fixture("alias-canonical");
  const stdout = await captureCli(f.service, [
    "inspect-packet-capture",
    f.path,
    "--fields",
    "bootp.type",
    "--format",
    "json",
  ]);
  const report = packetCaptureSchema.parse(
    parseEvidence(JSON.parse(stdout)).normalized_result,
  );
  expect(report.selection.fields).toEqual(["bootp.type"]);
  expect(report.tool.arguments).toContain("bootp.type");
  expect(report.packets).toEqual([
    { "frame.number": ["1"], "dhcp.type": ["1"] },
  ]);
});

it("inspects an immutable copy, preserves options and warnings, and releases its directory", async () => {
  const f = await fixture();
  const result = await f.service.inspect({
    path: f.path,
    fields: ["ip.addr"],
    display_filter: "udp",
    packet_limit: 10,
    decode_as: ["udp.port==5555,dns"],
  });
  const report = captureReport(result);
  expect(report.packets).toEqual([
    { "frame.number": ["1"], "ip.addr": ["192.0.2.1", "192.0.2.2"] },
  ]);
  expect(report.diagnostics).toBe("producer warning\n");
  expect(report.tool.version_diagnostics).toBe("version warning\n");
  expect(report.read_scope).toBe("up-to-input-packet-limit");
  expect(report.tool.arguments).toEqual([
    "-n",
    "-r",
    "capture",
    "-T",
    "json",
    "--no-duplicate-keys",
    "--temp-dir=.",
    "-2",
    "-c",
    "10",
    "-Y",
    "udp",
    "-d",
    "udp.port==5555,dns",
    "-e",
    "frame.number",
    "-e",
    "ip.addr",
  ]);
  expect((await readdir(f.directory)).sort()).toEqual([
    "producer.mjs",
    "recorded bytes.pcap",
  ]);
});

it.each([
  ["invalid-json", "not json\n", "TShark emitted malformed JSON."],
  [
    "unordered",
    '[{"_source":{"layers":{"frame.number":["2"]}}},{"_source":{"layers":{"frame.number":["1"]}}}]\n',
    "TShark returned unordered frames.",
  ],
])(
  "keeps the producer output of a refused %s packet reply",
  async (mode, stdout, reason) => {
    const f = await fixture(mode);
    const error = expectResultError(await f.service.inspect(addresses(f)));
    expect(error).toMatchObject({
      _tag: "AnalysisOutputError",
      operation: "inspect_packet_capture",
      reason,
    });
    expect(error.capturedOutput?.stdout).toBe(stdout);
    expect(error.cleanupIncomplete).toBe(false);
    expect(await f.workspaces()).toEqual([]);
  },
);

it("refuses a packet reply over the selected JSON expansion budget with the typed setting refusal", async () => {
  const f = await fixture("large", false, {
    REA_CAPTURE_PACKET_JSON_EXPANSION_BYTES: String(1024 * 1024),
  });
  const error = expectResultError(await f.service.inspect(addresses(f)));
  expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(error).toMatchObject({
    operation: "inspect_packet_capture",
    resource: "memory",
    limit: {
      setting: "capture.packet_json_expansion_bytes",
      effective_value: 1024 * 1024,
      source: "setting",
    },
  });
  expect(error.capturedOutput?.stdout.length).toBeGreaterThan(0);
  expect(analysisErrorRemediationAction(error)).toContain(
    "capture.packet_json_expansion_bytes",
  );
  const admitted = await fixture("large");
  expect(
    await admitted.service.inspect({
      path: admitted.path,
      fields: ["ip.addr"],
    }),
  ).toMatchObject({ ok: true });
});

it("refuses a malformed JSON expansion setting before reading the capture", async () => {
  const f = await fixture("ok", false, {
    REA_CAPTURE_PACKET_JSON_EXPANSION_BYTES: "1.5",
  });
  const error = expectResultError(await f.service.inspect(addresses(f)));
  expect(error).toMatchObject({
    _tag: "ConfigurationError",
    settings: [{ setting: "REA_CAPTURE_PACKET_JSON_EXPANSION_BYTES" }],
  });
});

it("selects TShark from PATH with the shared rule and records the selection", async () => {
  const f = await fixture("path");
  const result = await f.service.inspect(addresses(f));
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toMatchObject({
    tool: {
      configured_path: join(f.directory, "tshark"),
      selection_source: "path",
      path: join(f.directory, "producer.mjs"),
    },
  });
});

it.each([
  [
    "bad-version",
    "Packet capture inspection currently requires Wireshark 4.x or 5.x tools",
  ],
  [
    "foreign-version",
    "Expected TShark 4.x or 5.x; inspect the selected installation.",
  ],
] as const)(
  "refuses an unadmitted version banner before dissection: %s",
  async (mode, reason) => {
    const f = await fixture(mode);
    const error = expectResultError(await f.service.inspect(addresses(f)));
    expect(error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      reason: expect.stringContaining(reason),
    });
    expect(f.calls()).toBe(3);
  },
);

it("refuses a relative REA_TSHARK_COMMAND instead of searching PATH", async () => {
  const provider = new TsharkCaptureProvider(
    { REA_TSHARK_COMMAND: "tshark", PATH: "/usr/bin" },
    async () => {
      throw new Error("Must not launch");
    },
    async () => {
      throw new Error("Must not allocate");
    },
    "linux",
  );
  const error = expectResultError(
    await new PacketCaptureService(provider).inspect({
      path: "/recording.pcap",
      fields: ["ip.addr"],
    }),
  );
  expect(error).toMatchObject({
    _tag: "AnalysisCapabilityUnavailableError",
    reason: "REA_TSHARK_COMMAND must be an absolute path to the tshark binary",
  });
});

it.each([
  ["foreign-limiter", 1],
  ["directory-limiter", 0],
  ["relative-limiter", 0],
] as const)(
  "refuses a limiter that is not an absolute util-linux prlimit: %s",
  async (mode, launches) => {
    const f = await fixture(mode);
    const error = expectResultError(await f.service.inspect(addresses(f)));
    expect(error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      providerId: "tshark-capture",
      operation: "inspect_packet_capture",
      diagnostics: { configuration_key: "REA_TSHARK_PRLIMIT_COMMAND" },
    });
    expect(error.capturedOutput?.stdout).toBe(
      mode === "foreign-limiter" ? "prlimit (fixture) 1.0\n" : undefined,
    );
    expect(analysisErrorRemediationAction(error)).toContain(
      "util-linux prlimit",
    );
    expect(f.calls()).toBe(launches);
    expect(await f.workspaces()).toEqual([]);
  },
);

it("refuses limiter help output that is not valid UTF-8", async () => {
  const f = await fixture("probe-invalid-utf8");
  const error = expectResultError(await f.service.inspect(addresses(f)));
  expect(error).toMatchObject({
    _tag: "AnalysisCapabilityUnavailableError",
    diagnostics: {
      configuration_key: "REA_TSHARK_PRLIMIT_COMMAND",
      stage: "limiter",
      invalid_utf8_streams: ["stdout"],
    },
  });
  expect(error.capturedOutput?.stdout).toContain("--core");
});

it("preserves host capacity failures while starting a limiter probe", async () => {
  const f = await fixture("probe-launch-capacity");
  const error = expectResultError(await f.service.inspect(addresses(f)));
  expect(error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "capacity",
    diagnostics: { boundary: "host-capacity" },
    retryable: true,
  });
  expect(f.calls()).toBe(1);
});

it("reports the failed help probe's own output", async () => {
  const f = await fixture("probe-help-overflow");
  const error = expectResultError(await f.service.inspect(addresses(f)));
  expect(error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    fixedAllowance: { limit: 64 * 1024, unit: "bytes" },
    retryable: false,
  });
  expect(analysisErrorRemediationAction(error)).toContain(
    "REA_TSHARK_PRLIMIT_COMMAND",
  );
  expect(error.capturedOutput?.stdout).toMatch(/^h+$/u);
  expect(error.capturedOutput?.stdout).not.toContain("util-linux");
});

it("retains a limiter probe whose cleanup failed and retries it on close", async () => {
  const f = await fixture("probe-cleanup", true);
  const error = expectResultError(await f.service.inspect(addresses(f)));
  expect(error.cleanupIncomplete).toBe(true);
  expect(error.cleanupPrimary).toMatchObject({
    _tag: "AnalysisCapabilityUnavailableError",
    diagnostics: { configuration_key: "REA_TSHARK_PRLIMIT_COMMAND" },
  });
  expect(
    error.cleanupResources.some((resource) =>
      resource.startsWith("process-group:"),
    ),
  ).toBe(true);
  expect(await f.service.inspect(addresses(f))).toMatchObject({
    ok: false,
    error: { cleanupIncomplete: true },
  });
  expect(f.calls()).toBe(1);
  expect(await f.workspaces()).toHaveLength(1);
  f.allowCleanup();
  await f.service.close();
  expect(error.cleanupIncomplete).toBe(false);
  expect(await f.workspaces()).toEqual([]);
});

it("pins the C locale for limiter probes whatever locale the host selects", async () => {
  const f = await fixture("ok", false, {
    LC_ALL: "de_DE.ISO-8859-1",
    LANG: "de_DE.ISO-8859-1",
  });
  const result = await f.service.inspect(addresses(f));
  expect(result.ok).toBe(true);
  expect(f.probeEnvironments.length).toBeGreaterThan(0);
  for (const environment of f.probeEnvironments)
    expect(environment).toMatchObject({ LC_ALL: "C", LANG: "C" });
});

it("cancels during the limiter probe and releases the workspace", async () => {
  const f = await fixture("probe-wait");
  const error = expectResultError(
    await f.service.inspect(addresses(f), { signal: f.controller.signal }),
  );
  expect(error).toMatchObject({
    _tag: "AnalysisCancelledError",
    cleanupIncomplete: false,
  });
  expect(error.cause).toBe(f.controller.signal.reason);
  expect(f.calls()).toBe(1);
  expect(await f.workspaces()).toEqual([]);
});

it("rejects oversized selector lists and UTF-8 argv expansion before provider work", async () => {
  const f = await fixture();
  for (const selections of [
    { fields: Array.from({ length: 1025 }, () => "ip.addr") },
    { fields: ["x".repeat(8193)] },
    { fields: ["x".repeat(8192)], display_filter: "界".repeat(8192) },
    {
      fields: ["ip.addr"],
      decode_as: Array.from({ length: 1025 }, () => "udp.port==5555,dns"),
    },
  ]) {
    const error = expectResultError(
      await f.service.inspect({ path: f.path, ...selections }),
    );
    expect(error._tag).toBe("AnalysisInputError");
  }
  expect(f.calls()).toBe(0);
});

it("discovers installed protocols and field definitions without a capture", async () => {
  const f = await fixture();
  for (const [input, expected] of [
    [
      { query: "USB" },
      {
        records: [{ abbreviation: "usb", kind: "protocol", field_type: null }],
        output_window: { examined: 2, matching: 1, returned: 1 },
      },
    ],
    [
      { kind: "fields", protocol: "usb", limit: 1 },
      {
        records: [
          {
            abbreviation: "usb.idVendor",
            field_type: "FT_UINT16",
            source_line: 2,
          },
        ],
        output_window: {
          examined: 3,
          matching: 2,
          returned: 1,
          has_more: true,
        },
      },
    ],
    [
      { kind: "fields", protocol: "usb", offset: 1, limit: null },
      {
        records: [
          {
            kind: "field",
            name: "Other Vendor",
            abbreviation: "usb.idVendor",
            field_type: "FT_UINT32",
            parent_protocol: "usb",
            display_base: "BASE_HEX",
            bitmask: "0x0",
            description: "Second registration",
            source_line: 3,
          },
        ],
        output_window: { matching: 2, returned: 1, has_more: false },
      },
    ],
    [
      { kind: "fields", query: "destination" },
      {
        records: [
          {
            abbreviation: "ip.addr",
            description: "Source or destination",
            display_base: "",
          },
        ],
      },
    ],
    [
      { query: "no-such-protocol" },
      { records: [], output_window: { matching: 0, returned: 0 } },
    ],
  ] as const) {
    const result = await f.service.inspectFields(input);
    const report = packetFieldsCatalogSchema.parse(
      expectResultValue(result).normalized_result,
    );
    expect(report).toMatchObject(expected);
    expect(report.tool.arguments).toEqual(["-G", "fields"]);
    expect(report.tool.version_diagnostics).toBe("version warning\n");
    expect(report.diagnostics).toBe("glossary warning\n");
    expect(report.tool.plugins_diagnostics).toBe("glossary warning\n");
    expect(report.limits.output_bytes).toBe(32 * 1024 * 1024);
  }
  expect(await f.workspaces()).toEqual([]);
});

it("matches Unicode simple case-folded protocol and field glossary queries", async () => {
  const f = await fixture("unicode-search");
  for (const [input, expected] of [
    [{ kind: "protocols", query: "Σ" }, "greek.proto"],
    [{ kind: "fields", query: "Σ" }, "greek.field"],
  ] as const) {
    const result = await f.service.inspectFields(input);
    const report = packetFieldsCatalogSchema.parse(
      expectResultValue(result).normalized_result,
    );
    expect(report.records).toMatchObject([{ abbreviation: expected }]);
    expect(report.output_window.matching).toBe(1);
  }
});

it.each([
  "bad-version",
  "nonzero",
  "overflow",
  "wait",
  "oversized-tool",
  "invalid-json",
])("retains field discovery failure facts: %s", async (mode) => {
  const f = await fixture(mode);
  const error = expectResultError(
    await f.service.inspectFields({}, { signal: f.controller.signal }),
  );
  expect(error).toMatchObject({ operation: "inspect_packet_fields" });
  if (mode === "bad-version")
    expect(error.capturedOutput).toMatchObject({
      stdout: "TShark (Wireshark) 3.0.0\n",
      stderr: "version warning\n",
    });
  if (mode === "invalid-json")
    expect(error.capturedOutput?.stdout).toBe("not json\n");
  if (mode === "overflow") {
    expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
    if (!(error instanceof AnalysisResourceConstraintError))
      throw new Error("Expected command-output allowance refusal");
    expect(error).toMatchObject({
      resource: "memory",
      reportedLimits: { output_bytes: 32 * 1024 * 1024 },
      retryable: false,
    });
    expect(analysisErrorRemediationAction(error)).toContain(
      "producer_limits.output_bytes",
    );
    expect(analysisErrorRemediationAction(error)).not.toMatch(
      /Review the reported worker memory limits/u,
    );
  }
});

it("preserves discovery resource ownership through CLI shutdown retries", async () => {
  const f = await fixture("cleanup", true);
  try {
    const stdout = await captureCli(f.service, [
      "inspect-packet-fields",
      "--query",
      "usb",
      "--format",
      "json",
    ]);
    expect(JSON.parse(stdout)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        diagnostics: {
          cleanup_error: {
            details: { operation: "inspect_packet_fields" },
          },
        },
      },
    });
  } finally {
    f.allowCleanup();
    await f.service.close();
  }
});

it.each([false, true])(
  "keeps a physical nonzero exit primary over malformed UTF-8 (glossary: %s)",
  async (discovery) => {
    const f = await fixture("invalid-nonzero");
    const result = discovery
      ? await f.service.inspectFields({})
      : await f.service.inspect({ path: f.path, fields: ["observed"] });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        diagnostics: {
          exit_code: 1,
          stdout: expect.stringContaining("�"),
          stderr: expect.stringContaining("physical decoder failure"),
        },
      },
    });
  },
);

it.each([false, true])(
  "retains malformed-output failure and retries its workspace cleanup (glossary: %s)",
  async (discovery) => {
    const f = await fixture("invalid-stdout", true);
    try {
      const error = expectResultError(
        discovery
          ? await f.service.inspectFields({})
          : await f.service.inspect({ path: f.path, fields: ["observed"] }),
      );
      expect(error.cleanupIncomplete).toBe(true);
      const primary = error.cleanupPrimary;
      expect(primary).toMatchObject({
        _tag: "AnalysisOutputError",
        diagnostics: { invalid_utf8_streams: ["stdout"] },
        capturedOutput: { stdout: expect.stringContaining("�") },
      });
      await expect(f.service.close()).rejects.toMatchObject({
        cleanupIncomplete: true,
      });
      expect(await f.workspaces()).toHaveLength(1);
      f.allowCleanup();
      await f.service.close();
      expect(error.cleanupIncomplete).toBe(false);
      expect(primary?.capturedOutput?.stdout).toContain("�");
      expect(await f.workspaces()).toEqual([]);
    } finally {
      f.allowCleanup();
      await f.service.close();
    }
  },
);
