import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";

import { PcapProvider } from "../../../src/pcap/PcapProvider.js";
import { PCAP_TOOL_REMEDIATION } from "../../../src/pcap/PcapConfiguration.js";
import { primaryAnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  pcapResultSchemas,
  type PcapRequest,
} from "../../../src/domain/pcap/pcapAnalysis.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { holdFirstFileRead } from "../../support/holdFirstFileRead.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import type { PcapCommandLauncher } from "../../../src/pcap/PcapCommand.js";
import {
  CAPINFOS_OUTPUT,
  TSHARK_JSON,
  TSHARK_DNS_JSON,
  writeStubTools,
  type PcapStubToolsOptions,
} from "../../fixtures/pcap/pcapTestTools.js";

const it = test.skipIf(process.platform !== "linux");
const posixIt = test.skipIf(process.platform === "win32");

const providerWith = async (
  options: PcapStubToolsOptions & {
    launcher?: PcapCommandLauncher;
    beforeClose?: () => void;
  } = {},
) => {
  const root = await createTestTempDirectory("rea-pcap-");
  const { tshark, capinfos } = await writeStubTools(root, options);
  const provider = new PcapProvider({
    environment: { REA_TSHARK_COMMAND: tshark, REA_CAPINFOS_COMMAND: capinfos },
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
  });
  onTestFinished(async () => {
    options.beforeClose?.();
    await provider.close();
  });
  return {
    provider,
    root,
  };
};

const evidenceResult = async (
  provider: PcapProvider,
  request: PcapRequest,
): Promise<Record<string, unknown>> => {
  const result = await provider.execute(request);
  if (!result.ok) throw new Error(result.error.message);
  return pcapResultSchemas[request.operation].parse(result.value.result);
};

const captureFixture = async (root: string): Promise<string> => {
  const path = join(root, "capture.pcap");
  await writeFile(path, Buffer.from("pcap-fixture-bytes"));
  return path;
};

const inspectCapture = async (provider: PcapProvider, root: string) =>
  provider.execute({
    operation: "inspect_pcap_capture",
    input: { path: await captureFixture(root) },
  });

const captureResult = async (provider: PcapProvider, root: string) =>
  evidenceResult(provider, {
    operation: "inspect_pcap_capture",
    input: { path: await captureFixture(root) },
  });

it("inspects both tools without reading a capture", async () => {
  const { provider, root } = await providerWith();
  const result = await evidenceResult(provider, {
    operation: "inspect_pcap_client",
    input: {},
  });
  expect(result.client).toMatchObject({
    tshark_source: "environment",
    tshark_version: "TShark (Wireshark) 4.6.6-stub",
    tshark_sha256: createHash("sha256")
      .update(await readFile(join(root, "tshark")))
      .digest("hex"),
    tshark_identity_status: "verified",
    capinfos_source: "environment",
    capinfos_version: "Capinfos (Wireshark) 4.6.6-stub",
    capinfos_sha256: createHash("sha256")
      .update(await readFile(join(root, "capinfos")))
      .digest("hex"),
    capinfos_identity_status: "verified",
  });
});

it("inspects a capture with endpoints, DNS, TLS SNI, and HTTP", async () => {
  const { provider, root } = await providerWith();
  const path = await captureFixture(root);
  const result = await evidenceResult(provider, {
    operation: "inspect_pcap_capture",
    input: { path },
  });
  expect(result.target).toMatchObject({
    path,
    bytes: 18,
    sha256: createHash("sha256").update("pcap-fixture-bytes").digest("hex"),
  });
  expect(result.file_type).toBe("Wireshark/tcpdump/... - pcap");
  expect(result.capture_start).toBe("2026-10-11T14:13:40.608505Z");
  expect(result.capture_end).toBe("2026-10-11T14:13:40.981978Z");
  expect(result.packet_count).toBe(3);
  expect(result.snapshot_length).toBe(262144);
  expect(result.endpoints).toEqual(
    expect.arrayContaining([
      { address: "192.168.1.100", port: null, packet_count: 3 },
      { address: "8.8.8.8", port: null, packet_count: 1 },
    ]),
  );
  expect(result.dns_queries).toEqual([
    {
      query: "api.example.com",
      query_labels_hex: ["617069", "6578616d706c65", "636f6d"],
      response_addresses: ["93.184.216.34"],
      response_address_count: 1,
    },
  ]);
  expect(result.tls_sni_values).toEqual(["api.example.com"]);
  expect(result.http_request_uris).toEqual(["http://api.example.com/v1/data"]);
  expect(result.coverage).toBe("complete");
});

it("retains DNS answers and exposes declared truncation as partial coverage", async () => {
  const { provider, root } = await providerWith({
    dnsJson: TSHARK_DNS_JSON.replace("00018180", "00018380"),
  });
  const result = await inspectCapture(provider, root);
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.result).toMatchObject({
    coverage: "partial",
    dns_queries: [
      { query: "api.example.com", response_addresses: ["93.184.216.34"] },
    ],
  });
  expect(result.value.limitations).toContain(
    "DNS wire parsing: DNS message declares truncation (TC); captured records are incomplete",
  );
  expect(result.value.limitations).toContainEqual(
    expect.stringContaining("DNS messages declare truncation"),
  );
});

it.each([0, 1])(
  "preserves packet-count mismatch facts while accepting an empty capture: capinfos=%s",
  async (count) => {
    const { provider, root } = await providerWith({
      tsharkJson: "[]",
      dnsJson: "[]",
      capinfosText: `File type: pcap\nFile encapsulation: Ethernet\nNumber of packets: ${String(count)}\n`,
    });
    const result = await inspectCapture(provider, root);
    if (count === 0) {
      if (!result.ok) throw result.error;
      expect(result.value.result).toMatchObject({
        packet_count: 0,
        coverage: "complete",
      });
    } else {
      if (result.ok) throw new Error("Expected contradictory counts");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "unreadable_output",
        details: {
          diagnostics: {
            reason: "packet_count_mismatch",
            capinfos_packet_count: 1,
            tshark_packet_count: 0,
          },
        },
      });
    }
  },
);

it("retains both observed digests when capinfos disagrees with the snapshot", async () => {
  const reported = "0".repeat(64);
  const { provider, root } = await providerWith({
    capinfosText: `File type: pcap\nFile encapsulation: Ethernet\nNumber of packets: 0\nSHA256: ${reported}\n`,
  });
  const result = await inspectCapture(provider, root);
  if (result.ok) throw new Error("Expected contradictory snapshot digest");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unreadable_output",
    details: {
      diagnostics: {
        reason: "capture_sha256_mismatch",
        capinfos_sha256: reported,
        snapshot_sha256: createHash("sha256")
          .update("pcap-fixture-bytes")
          .digest("hex"),
      },
    },
  });
});

it("retains an absolute HTTP request target without a Host-derived full URI", async () => {
  const { provider, root } = await providerWith({ httpAbsoluteUriOnly: true });
  const path = await captureFixture(root);
  const result = await evidenceResult(provider, {
    operation: "inspect_pcap_capture",
    input: { path },
  });
  expect(result.http_request_uris).toEqual(["http://proxy.example.test/path"]);
  expect(result.coverage).toBe("complete");
});

it.each(["stdout", "stderr"] as const)(
  "refuses replacement-decoded TShark %s and names its invalid stream",
  async (stream) => {
    const { provider, root } = await providerWith({
      invalidTsharkStream: stream,
    });
    const result = await inspectCapture(provider, root);
    if (result.ok) throw new Error("Expected malformed producer encoding");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unreadable_output",
      details: {
        diagnostics: { stage: "tshark", invalid_utf8_streams: [stream] },
      },
    });
  },
);

it("keeps a literal replacement character in valid TShark UTF-8", async () => {
  const { provider, root } = await providerWith({ literalReplacement: true });
  const result = await captureResult(provider, root);
  expect(result.http_request_uris).toEqual(["http://api.example.com/�"]);
  expect(result.coverage).toBe("complete");
});

posixIt.each([
  ["TShark", "stdout", { invalidTsharkVersionStream: "stdout" }],
  ["TShark", "stderr", { invalidTsharkVersionStream: "stderr" }],
  ["Capinfos", "stdout", { invalidCapinfosVersionStream: "stdout" }],
  ["Capinfos", "stderr", { invalidCapinfosVersionStream: "stderr" }],
] as const)(
  "refuses replacement-decoded %s version %s before banner parsing",
  async (tool, stream, options) => {
    const { provider } = await providerWith(options);
    const result = await provider.execute({
      operation: "inspect_pcap_client",
      input: {},
    });
    if (result.ok) throw new Error("Expected malformed version output");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unreadable_output",
      details: {
        diagnostics: { stage: "version", invalid_utf8_streams: [stream] },
        captured_output: { stdout: expect.stringContaining(tool) },
      },
    });
  },
);

posixIt(
  "keeps a literal replacement character in a valid version",
  async () => {
    const { provider } = await providerWith({ literalTsharkVersion: true });
    expect(
      await evidenceResult(provider, {
        operation: "inspect_pcap_client",
        input: {},
      }),
    ).toMatchObject({
      client: { tshark_version: "TShark (Wireshark) 4.6.6�-stub" },
    });
  },
);

it.each(["stdout", "stderr"] as const)(
  "refuses replacement-decoded capinfos %s before metadata parsing",
  async (stream) => {
    const { provider, root } = await providerWith({
      invalidCapinfosStream: stream,
    });
    const result = await inspectCapture(provider, root);
    if (result.ok) throw new Error("Expected malformed producer encoding");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unreadable_output",
      details: {
        diagnostics: { stage: "capinfos", invalid_utf8_streams: [stream] },
      },
    });
  },
);

it.each([
  { stage: "capinfos", denySnapshotClose: false },
  { stage: "tshark", denySnapshotClose: false },
  { stage: "capinfos", denySnapshotClose: true },
  { stage: "tshark", denySnapshotClose: true },
] as const)(
  "retires $stage cleanup with its snapshot (snapshot close denied: $denySnapshotClose)",
  async ({ stage, denySnapshotClose }) => {
    let mayClean = false;
    let producerLaunches = 0;
    let cleanupAttempts = 0;
    const launcher: PcapCommandLauncher = async (spawn) => {
      const selectedStage = spawn.arguments.includes("-M")
        ? "capinfos"
        : spawn.arguments.includes("-T")
          ? "tshark"
          : undefined;
      const launched = await spawnOwnedProviderProcess(spawn);
      if (selectedStage !== stage) return launched;
      producerLaunches += 1;
      const cleanupOwned =
        launched.cleanup ??
        (() => cleanupOwnedProcessGroup(launched.ownership));
      return {
        ...launched,
        cleanup: async () => {
          cleanupAttempts++;
          const cleaned = await cleanupOwned();
          if (!mayClean) throw new Error("injected retained cleanup failure");
          return cleaned;
        },
      };
    };
    const { provider, root } = await providerWith({
      launcher,
      beforeClose: () => {
        mayClean = true;
      },
    });
    const path = await captureFixture(root);
    const result = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path },
    });
    if (result.ok) throw new Error("Expected cleanup to remain unresolved");
    expect(result.error).toMatchObject({ cleanupIncomplete: true });
    expect(result.error.diagnostics).toMatchObject({
      reason: "injected retained cleanup failure",
      previous_error: null,
      captured_output: {
        stdout: stage === "capinfos" ? CAPINFOS_OUTPUT + "\n" : TSHARK_JSON,
        truncated: false,
      },
    });
    expect(result.error.partialObservation).toMatchObject({
      normalized_result:
        stage === "capinfos"
          ? {
              stage: "capinfos-complete-tshark-not-run",
              packet_count: 3,
            }
          : {
              coverage: "partial",
              packet_count: 3,
              endpoints: expect.any(Array),
            },
    });
    expect(producerLaunches).toBe(1);
    expect(
      Buffer.compare(await readFile(path), Buffer.from("pcap-fixture-bytes")),
    ).toBe(0);
    const snapshotPath = result.error.cleanupResources.find((resource) =>
      resource.endsWith("/capture.pcap"),
    );
    if (snapshotPath === undefined)
      throw new Error("Missing retained snapshot");
    expect(
      result.error.cleanupResources.some((resource) =>
        resource.startsWith("process-group:"),
      ),
    ).toBe(true);
    const originatingCause = result.error.cause;
    const originatingObservation = result.error.partialObservation;
    const attemptsBeforeClose = cleanupAttempts;
    mayClean = true;
    if (denySnapshotClose) {
      const close = PrivateRuntimeRoot.prototype.close;
      const denied = vi
        .spyOn(PrivateRuntimeRoot.prototype, "close")
        .mockImplementation(function (this: PrivateRuntimeRoot) {
          if (this.path === dirname(snapshotPath))
            return Promise.reject(new Error("injected snapshot close failure"));
          return close.call(this);
        });
      try {
        await expect(provider.close()).rejects.toMatchObject({
          cleanupIncomplete: true,
        });
        expect(result.error.cleanupIncomplete).toBe(true);
        expect(cleanupAttempts).toBe(attemptsBeforeClose + 1);
        expect(
          Buffer.compare(
            await readFile(snapshotPath),
            Buffer.from("pcap-fixture-bytes"),
          ),
        ).toBe(0);
      } finally {
        denied.mockRestore();
      }
    }
    await provider.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.cause).toBe(originatingCause);
    expect(result.error.partialObservation).toBe(originatingObservation);
    expect(cleanupAttempts).toBe(attemptsBeforeClose + 1);
    await expect(readFile(snapshotPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it("reports a non-capture file as unsupported", async () => {
  const { provider, root } = await providerWith({ failCapinfos: true });
  const failPath = join(root, "fail.pcap");
  await writeFile(failPath, "not a capture file");
  const result = await provider.execute({
    operation: "inspect_pcap_capture",
    input: { path: failPath },
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unsupported_target",
  });
});

it.for([
  "ber",
  "mime",
  "mp4",
  "json",
  "m_module",
  "rfc7468",
  "ruby_marshal",
  "tnef",
])(
  "refuses a file capinfos opens as the whole-file %s type",
  async (fileType) => {
    const launches = { capinfos: 0, tshark: 0 };
    const launcher: PcapCommandLauncher = (spawn) => {
      if (spawn.arguments.includes("-M")) launches.capinfos += 1;
      if (spawn.arguments.includes("-T")) launches.tshark += 1;
      return spawnOwnedProviderProcess(spawn);
    };
    const { provider, root } = await providerWith({
      launcher,
      capinfosText: [
        `File type:           ${fileType}`,
        `File encapsulation:  ${fileType}`,
        "Number of packets:   1",
      ].join("\n"),
    });
    const path = join(root, "picture.png");
    await writeFile(path, Buffer.from("not a packet capture"));
    const result = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "unsupported",
        format: "pcap",
        reason: `capinfos opened the file as the Wireshark "${fileType}" file type, which presents a whole non-capture file as one record; it is not a packet capture`,
      },
    });
    expect(launches).toEqual({ capinfos: 1, tshark: 0 });
  },
);

it("reports relative configuration and missing capinfos as capability gaps", async () => {
  const root = await createTestTempDirectory("rea-pcap-config-");
  const { tshark } = await writeStubTools(root);
  for (const { environment, refused } of [
    {
      environment: { REA_TSHARK_COMMAND: "relative/tshark" },
      refused: { setting: "REA_TSHARK_COMMAND", configured: "relative/tshark" },
    },
    {
      environment: {
        REA_TSHARK_COMMAND: tshark,
        REA_CAPINFOS_COMMAND: "relative/capinfos",
      },
      refused: {
        setting: "REA_CAPINFOS_COMMAND",
        configured: "relative/capinfos",
      },
    },
    {
      environment: {
        REA_TSHARK_COMMAND: tshark,
        REA_CAPINFOS_COMMAND: join(root, "missing-capinfos"),
      },
      refused: undefined,
    },
  ]) {
    const provider = new PcapProvider({ environment });
    onTestFinished(() => provider.close());
    expect((await provider.inspectAvailability()).status).toBe("unavailable");
    const result = await provider.execute({
      operation: "inspect_pcap_client",
      input: {},
    });
    if (result.ok) throw new Error("expected unavailable tools");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "capability_unavailable",
      details: { provider_id: "pcap", operation: "inspect_pcap_client" },
    });
    if (refused !== undefined)
      expect(projected).toMatchObject({
        retryable: false,
        details: {
          reason: expect.stringContaining(
            `${refused.setting} must be an absolute path`,
          ),
          diagnostics: { configured: refused.configured },
        },
      });
    expect(projected.remediation.action).toBe(PCAP_TOOL_REMEDIATION);
  }
});

posixIt(
  "preserves the limiter repair in readiness and refuses capture before reading input",
  async () => {
    const root = await createTestTempDirectory("rea-pcap-prlimit-");
    const tools = await writeStubTools(root);
    const configured = "relative/prlimit";
    const provider = new PcapProvider({
      platform: "linux",
      environment: {
        REA_TSHARK_COMMAND: tools.tshark,
        REA_CAPINFOS_COMMAND: tools.capinfos,
        REA_TSHARK_PRLIMIT_COMMAND: configured,
      },
    });
    onTestFinished(() => provider.close());
    const availability = await provider.inspectAvailability();
    expect(availability).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("Cannot establish the selected Linux"),
      remediation: expect.stringMatching(
        /REA_TSHARK_PRLIMIT_COMMAND.*\/usr\/bin\/prlimit.*absolute.*executable.*util-linux prlimit/iu,
      ),
    });
    if (availability.status !== "unavailable")
      throw new Error("Expected an unavailable limiter");
    const result = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path: join(root, "not-created.pcap") },
    });
    if (result.ok) throw new Error("expected an unusable limiter");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "capability_unavailable",
      message: expect.stringContaining("must be absolute"),
      remediation: { action: availability.remediation },
      details: {
        provider_id: "pcap",
        operation: "inspect_pcap_capture",
        diagnostics: {
          configuration_key: "REA_TSHARK_PRLIMIT_COMMAND",
          configured,
        },
      },
    });
  },
);

it("rejects a different util-linux command before opening capture bytes", async () => {
  const root = await createTestTempDirectory("rea-pcap-other-util-linux-");
  const tools = await writeStubTools(root);
  const configured = "/usr/bin/lsblk";
  const provider = new PcapProvider({
    environment: {
      REA_TSHARK_COMMAND: tools.tshark,
      REA_CAPINFOS_COMMAND: tools.capinfos,
      REA_TSHARK_PRLIMIT_COMMAND: configured,
    },
  });
  try {
    const result = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path: join(root, "not-created.pcap") },
    });
    if (result.ok) throw new Error("expected an unusable limiter");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "capability_unavailable",
      details: {
        diagnostics: {
          configuration_key: "REA_TSHARK_PRLIMIT_COMMAND",
          configured,
        },
        captured_output: { stdout: expect.stringContaining("--output") },
      },
    });
  } finally {
    await provider.close();
  }
});

it("accepts real prlimit selected through differently named symlinks", async () => {
  const root = await createTestTempDirectory("rea-pcap-prlimit-alias-");
  const tools = await writeStubTools(root);
  for (const name of ["bounded-capture", " limiter "]) {
    const limiter = join(root, name);
    await symlink("/usr/bin/prlimit", limiter);
    const provider = new PcapProvider({
      environment: {
        REA_TSHARK_COMMAND: tools.tshark,
        REA_CAPINFOS_COMMAND: tools.capinfos,
        REA_TSHARK_PRLIMIT_COMMAND: limiter,
      },
    });
    try {
      const result = await inspectCapture(provider, root);
      if (!result.ok) throw result.error;
      expect(result.value.result).toMatchObject({ coverage: "complete" });
    } finally {
      await provider.close();
    }
  }
});

it.each([
  { pass: "selected", invalidUtf8: false },
  { pass: "dns", invalidUtf8: false },
  { pass: "selected", invalidUtf8: true },
  { pass: "metadata", invalidUtf8: false },
  { pass: "digest", invalidUtf8: false },
] as const)(
  "retains invalid $pass output cleanup ownership (UTF-8: $invalidUtf8) and retries it with the snapshot",
  async ({ pass, invalidUtf8 }) => {
    const capinfosPass = pass === "metadata" || pass === "digest";
    const capinfosText =
      pass === "metadata"
        ? "not capinfos"
        : `${CAPINFOS_OUTPUT}\nSHA256: ${"0".repeat(64)}`;
    const failureText = capinfosPass
      ? pass === "digest"
        ? "SHA256 disagrees"
        : "did not provide machine-readable"
      : invalidUtf8
        ? "not valid UTF-8"
        : "malformed JSON";
    let mayClean = false;
    let cleanupAttempts = 0;
    const launcher: PcapCommandLauncher = async (spawn) => {
      const launched = await spawnOwnedProviderProcess(spawn);
      if (
        capinfosPass
          ? !spawn.arguments.includes("-M")
          : !spawn.arguments.includes("-T") ||
            spawn.arguments.includes("-x") !== (pass === "dns")
      )
        return launched;
      const cleanupOwned =
        launched.cleanup ??
        (() => cleanupOwnedProcessGroup(launched.ownership));
      return {
        ...launched,
        cleanup: async () => {
          cleanupAttempts += 1;
          const cleaned = await cleanupOwned();
          if (!mayClean) throw new Error("injected output cleanup failure");
          return cleaned;
        },
      };
    };
    const { provider, root } = await providerWith({
      launcher,
      ...(capinfosPass
        ? { capinfosText }
        : invalidUtf8
          ? { invalidTsharkStream: "stdout" as const }
          : pass === "dns"
            ? { malformedDnsJson: true }
            : { tsharkJson: "{" }),
      beforeClose: () => {
        mayClean = true;
      },
    });
    const path = await captureFixture(root);
    const result = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path },
    });
    if (result.ok) throw new Error("Expected malformed output cleanup failure");
    expect(result.error).toMatchObject({ cleanupIncomplete: true });
    expect(result.error.diagnostics).toMatchObject({
      cleanup_error: {
        details: {
          diagnostics: {
            reason: "injected output cleanup failure",
            captured_output: {
              stdout: capinfosPass
                ? capinfosText + "\n"
                : invalidUtf8
                  ? expect.stringContaining("�")
                  : "{",
              truncated: false,
            },
          },
        },
      },
    });
    const primary = primaryAnalysisError(result.error);
    expect(primary).toMatchObject({
      _tag: invalidUtf8 ? "AnalysisOutputError" : "AnalysisProtocolError",
      message: expect.stringContaining(failureText),
    });
    const snapshot = result.error.cleanupResources.find((resource) =>
      resource.endsWith("/capture.pcap"),
    );
    if (snapshot === undefined)
      throw new Error("Missing retained output snapshot");
    expect(
      result.error.cleanupResources.some((resource) =>
        resource.startsWith("process-group:"),
      ),
    ).toBe(true);
    expect(
      (await readFile(snapshot)).equals(Buffer.from("pcap-fixture-bytes")),
    ).toBe(true);
    const attempts = cleanupAttempts;
    mayClean = true;
    await provider.close();
    expect(cleanupAttempts).toBe(attempts + 1);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(primaryAnalysisError(result.error)).toBe(primary);
    await expect(readFile(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

const nodeTool = async (
  root: string,
  name: string,
  body: string,
): Promise<string> => {
  const path = join(root, name);
  await writeFile(
    path,
    `#!/usr/bin/env -S ${process.execPath} --jitless --max-old-space-size=64\nconst fs = require('node:fs'); const crypto = require('node:crypto');\n${body}\n`,
    { mode: 0o755 },
  );
  return path;
};
const versionProbe =
  "if (process.argv[2] === '--version') { console.log((process.argv[1].includes('capinfos') ? 'Capinfos' : 'TShark') + ' (Wireshark) 4.6.6-test'); process.exit(0); }";

it("refuses observations whose owned snapshot changed during dissection", async () => {
  const root = await createTestTempDirectory("rea-pcap-mutated-");
  const { capinfos } = await writeStubTools(root);
  const path = await captureFixture(root);
  const before = await readFile(path);
  const tshark = await nodeTool(
    root,
    "tshark.cjs",
    `${versionProbe}
const selected = process.argv[process.argv.indexOf('-r') + 1];
fs.chmodSync(selected, 0o600); fs.writeFileSync(selected, 'changed private snapshot');
console.log(process.argv.includes("-x") ? ${JSON.stringify(TSHARK_DNS_JSON)} : ${JSON.stringify(TSHARK_JSON)});`,
  );
  const provider = new PcapProvider({
    environment: { REA_TSHARK_COMMAND: tshark, REA_CAPINFOS_COMMAND: capinfos },
  });
  onTestFinished(() => provider.close());
  const result = await provider.execute({
    operation: "inspect_pcap_capture",
    input: { path },
  });
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "artifact_changed",
    });
  expect(Buffer.compare(await readFile(path), before)).toBe(0);
});

it("binds both tools to the snapshot when the original capture changes", async () => {
  const root = await createTestTempDirectory("rea-pcap-identity-");
  const path = join(root, "caller capture.pcap");
  await writeFile(path, "192.0.2.1");
  const capinfos = await nodeTool(
    root,
    "capinfos.cjs",
    `${versionProbe}
const selected = process.argv.at(-1); const bytes = fs.readFileSync(selected);
console.log('File type: pcap\\nFile encapsulation: Raw IP\\nNumber of packets: 1\\nSHA256: ' + crypto.createHash('sha256').update(bytes).digest('hex'));
fs.writeFileSync(${JSON.stringify(path)}, '192.0.2.2');`,
  );
  const tshark = await nodeTool(
    root,
    "tshark.cjs",
    `${versionProbe}
const selected = process.argv[process.argv.indexOf('-r') + 1];
console.log(JSON.stringify([{_source:{layers:{'frame.number':['1'],'frame.protocols':['ip'],'ip.src':[fs.readFileSync(selected,'utf8')]}}}]));`,
  );
  const provider = new PcapProvider({
    environment: { REA_TSHARK_COMMAND: tshark, REA_CAPINFOS_COMMAND: capinfos },
  });
  onTestFinished(() => provider.close());
  const result = await provider.execute({
    operation: "inspect_pcap_capture",
    input: { path },
  });
  if (!result.ok) throw result.error;
  const value = pcapResultSchemas.inspect_pcap_capture.parse(
    result.value.result,
  );
  expect(value.target.sha256).toBe(
    createHash("sha256").update("192.0.2.1").digest("hex"),
  );
  expect(value.endpoints).toEqual([
    { address: "192.0.2.1", port: null, packet_count: 1 },
  ]);
  expect(await readFile(path, "utf8")).toBe("192.0.2.2");
});

it.each(["probe", "capinfos", "tshark"] as const)(
  "preserves in-flight %s cancellation and cleans up",
  async (phase) => {
    const root = await createTestTempDirectory("rea-pcap-cancel-");
    const marker = join(root, "ready");
    const slow = await nodeTool(
      root,
      `slow-${phase}.cjs`,
      `${phase !== "probe" ? versionProbe : ""}
fs.writeFileSync(${JSON.stringify(marker)}, 'ready'); setInterval(() => {}, 1000);`,
    );
    const { capinfos, tshark } = await writeStubTools(root);
    const path = await captureFixture(root);
    const provider = new PcapProvider({
      environment: {
        REA_TSHARK_COMMAND: phase === "capinfos" ? tshark : slow,
        REA_CAPINFOS_COMMAND: phase === "capinfos" ? slow : capinfos,
      },
    });
    onTestFinished(() => provider.close());
    const controller = new AbortController();
    const toolStart = phaseArrival();
    const watcher = watch(root, (_event, name) => {
      if (name === "ready") toolStart.arrive();
    });
    const pending = provider.execute(
      { operation: "inspect_pcap_capture", input: { path } },
      { signal: controller.signal },
    );
    await withVerifierCleanup(async () => {
      await toolStart.reached(pending, `${phase} tool startup`);
      controller.abort(new Error("caller cancellation"));
      const result = await pending;
      if (result.ok) throw new Error("expected cancellation");
      expect(projectAnalysisError(result.error).code).toBe("cancelled");
      await provider.close();
    }, [
      () => controller.abort(),
      async () => {
        await pending;
      },
      () => watcher.close(),
    ]);
  },
);

it.each(["change", "cancel"] as const)(
  "preserves %s during snapshot acquisition",
  async (action) => {
    const { provider, root } = await providerWith();
    const path = await captureFixture(root);
    const controller = new AbortController();
    const held = await holdFirstFileRead(path);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const pending = provider.execute(
      { operation: "inspect_pcap_capture", input: { path } },
      { signal: controller.signal },
    );
    await withVerifierCleanup(async () => {
      await held.reached(pending, "snapshot read");
      if (action === "cancel") controller.abort();
      else await writeFile(path, "changed source bytes");
      held.release();
      const result = await pending;
      if (result.ok) throw new Error("expected interrupted acquisition");
      expect(result.error._tag).toBe(
        action === "cancel"
          ? "AnalysisCancelledError"
          : "AnalysisArtifactChangedError",
      );
    }, [
      held.release,
      async () => {
        await pending;
      },
    ]);
  },
);

it("admits one capture and drains it before close releases resources", async () => {
  const { provider, root } = await providerWith();
  const path = await captureFixture(root);
  const held = await holdFirstFileRead(path);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const pending = provider.execute({
    operation: "inspect_pcap_capture",
    input: { path },
  });
  let closing: Promise<void> | undefined;
  await withVerifierCleanup(async () => {
    await held.reached(pending, "snapshot read");
    const concurrent = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path },
    });
    expect(concurrent.ok).toBe(false);
    if (!concurrent.ok)
      expect(projectAnalysisError(concurrent.error)).toMatchObject({
        code: "resource_constraint",
        details: { resource: "capacity" },
      });
    let closed = false;
    closing = provider.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    held.release();
    expect((await pending).ok).toBe(true);
    await closing;
    const afterClose = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path },
    });
    expect(afterClose.ok).toBe(false);
  }, [
    held.release,
    async () => {
      await pending;
    },
    async () => {
      await closing;
    },
  ]);
});

it.each([false, true])(
  "retains failed snapshot cleanup after an analysis failure=%s",
  async (failCapinfos) => {
    const { provider, root } = await providerWith({ failCapinfos });
    const path = await captureFixture(root);
    let retained: PrivateRuntimeRoot | undefined;
    const spy = vi
      .spyOn(PrivateRuntimeRoot.prototype, "close")
      .mockImplementation(function (this: PrivateRuntimeRoot) {
        retained = this;
        return Promise.reject(new Error("controlled cleanup failure"));
      });
    const result = await provider.execute({
      operation: "inspect_pcap_capture",
      input: { path },
    });
    try {
      if (result.ok) throw new Error("Cleanup failure cannot return success");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cleanup_incomplete",
      });
      if (failCapinfos)
        expect(projectAnalysisError(result.error)).toMatchObject({
          details: {
            diagnostics: { primary_error: { code: "unsupported_target" } },
          },
        });
      else
        expect(result.error.partialObservation).toMatchObject({
          operation: "inspect_pcap_capture",
          normalized_result: { packet_count: 3 },
        });
      expect(retained).toBeDefined();
      await expect(provider.close()).rejects.toMatchObject({
        cleanupIncomplete: true,
      });
    } finally {
      spy.mockRestore();
    }
    await provider.close();
    if (!result.ok) expect(result.error.cleanupIncomplete).toBe(false);
    await expect(
      readFile(join(retained!.path, "capture.pcap")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("requests HTTP/2 URI facts and projects them through capture inspection", async () => {
  const { provider, root } = await providerWith({ http2Uri: true });
  const result = await captureResult(provider, root);
  expect(result.http_request_uris).toEqual(["http://example.test/h2"]);
  expect(result.http_request_uri_count).toBe(1);
  expect(result.coverage).toBe("complete");
});

it("keeps the packet summary when only the DNS wire pass exits unsuccessfully", async () => {
  const { provider, root } = await providerWith({ failDnsPass: true });
  const result = await inspectCapture(provider, root);
  if (!result.ok) throw result.error;
  expect(result.value.result).toMatchObject({
    coverage: "partial",
    packet_count: 3,
  });
});

it("names the output budget that stopped only the DNS pass and admits both passes once raised", async () => {
  const padded = (json: string) =>
    `[${" ".repeat(8 * 1024 * 1024 + 1024)}${json.slice(1)}`;
  const dnsJson = padded(TSHARK_DNS_JSON);
  const stopped = await providerWith({ dnsJson });
  expect(await captureResult(stopped.provider, stopped.root)).toMatchObject({
    coverage: "partial",
    dns_identity_limit: {
      control_kind: "parameter",
      parameter: "producer_limits.output_bytes",
      effective_value: 8 * 1024 * 1024,
      default_value: 8 * 1024 * 1024,
      unit: "bytes",
      minimum: 1,
      applies_at: "next_call",
    },
  });

  const raised = await providerWith({
    dnsJson,
    tsharkJson: padded(TSHARK_JSON),
  });
  const result = await evidenceResult(raised.provider, {
    operation: "inspect_pcap_capture",
    input: {
      path: await captureFixture(raised.root),
      producer_limits: { output_bytes: 9 * 1024 * 1024 },
    },
  });
  expect(result).toMatchObject({
    coverage: "complete",
    tls_sni_values: ["api.example.com"],
  });
  expect(result).not.toHaveProperty("dns_identity_limit");
});

it("reports partial DNS coverage when raw extraction fails without selected DNS facts", async () => {
  const base: { _source: { layers: Record<string, unknown> } }[] =
    JSON.parse(TSHARK_JSON);
  for (const packet of base) {
    for (const key of Object.keys(packet._source.layers)) {
      if (key === "dns" || key === "dns_raw" || key.startsWith("dns."))
        delete packet._source.layers[key];
    }
  }
  const { provider, root } = await providerWith({
    malformedDnsJson: true,
    tsharkJson: JSON.stringify(base),
  });
  const result = await inspectCapture(provider, root);
  if (!result.ok) throw result.error;
  expect(result.value.result).toMatchObject({
    coverage: "partial",
    dns_queries: [],
    dns_query_count: 0,
  });
  expect(result.value.limitations.join(" ")).toContain(
    "DNS wire identity extraction was unavailable",
  );
});

it("skips the second tshark DNS pass when base dissection observes no DNS, mDNS, or LLMNR traffic", async () => {
  const base: { _source: { layers: Record<string, unknown> } }[] =
    JSON.parse(TSHARK_JSON);
  for (const packet of base) {
    packet._source.layers["frame.protocols"] = ["eth:ethertype:ip:tcp:tls"];
    for (const key of Object.keys(packet._source.layers)) {
      if (key === "dns" || key === "dns_raw" || key.startsWith("dns."))
        delete packet._source.layers[key];
    }
  }
  const { provider, root } = await providerWith({
    malformedDnsJson: true,
    tsharkJson: JSON.stringify(base),
  });
  const result = await inspectCapture(provider, root);
  if (!result.ok) throw result.error;
  expect(result.value.result).toMatchObject({
    coverage: "complete",
    packet_count: base.length,
    dns_queries: [],
    dns_query_count: 0,
  });
  expect(result.value.limitations.join(" ")).not.toContain(
    "DNS wire identity extraction",
  );
});
