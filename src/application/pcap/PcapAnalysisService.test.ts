import { emptyPcapCaptureFields } from "../../../tests/fixtures/pcap/emptyPcapCaptureFields.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { expect, it } from "vitest";

import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import { parseEvidence } from "../../domain/evidence.js";
import { pcapResultSchemas } from "../../domain/pcap/pcapAnalysis.js";
import { ok } from "../../domain/result.js";

import { createPcapAnalysisService } from "../ProviderOperationServices.js";

const identity = {
  id: "pcap",
  name: "Packet capture analysis",
  version: "test",
};
const path = "/captures/selected.pcap";
const target = { path, bytes: 24, sha256: "c".repeat(64) };
const client = {
  tshark_command: "/selected/tshark",
  tshark_source: "environment",
  tshark_version: "4.6.6",
  tshark_resolved_path: null,
  tshark_sha256: null,
  tshark_identity_status: "unresolved",
  capinfos_command: "/selected/capinfos",
  capinfos_source: "environment",
  capinfos_version: "4.6.6",
  capinfos_resolved_path: null,
  capinfos_sha256: null,
  capinfos_identity_status: "unresolved",
};
const capture = {
  client,
  target,
  ...emptyPcapCaptureFields(),
};

it.each(["inspect_pcap_client", "inspect_pcap_capture"] as const)(
  "seals %s Evidence with its own subject and confidence",
  async (operation) => {
    const execution = createAnalysisExecution(
      operation === "inspect_pcap_client" ? { client } : capture,
      identity,
      {
        ...(operation === "inspect_pcap_capture"
          ? {
              subject: {
                path,
                sha256: target.sha256,
                format: "file" as const,
              },
            }
          : {}),
        limitations: ["Fixture observation; no live tool verification"],
        rawResult: { selected_output: "preserved" },
      },
    );
    const service = createPcapAnalysisService({
      inspectAvailability: () => Promise.reject(new Error("unused")),
      close: async () => {},
      execute: async () => ok(execution),
    });
    const result = await service.execute(
      operation,
      operation === "inspect_pcap_client" ? {} : { path },
    );
    if (!result.ok) throw result.error;
    const evidence = parseEvidence(result.value);
    expect(evidence.operation).toBe(operation);
    expect(evidence.provider).toEqual(identity);
    expect(evidence.raw_result).toEqual({ selected_output: "preserved" });
    expect(evidence.limitations).toContain(
      "Fixture observation; no live tool verification",
    );
    expect(evidence.parameters).toEqual(
      operation === "inspect_pcap_client" ? {} : { path },
    );
    expect(evidence.normalized_result).toEqual(
      operation === "inspect_pcap_client" ? { client } : capture,
    );
    expect(evidence.confidence).toBe(
      operation === "inspect_pcap_capture" ? "derived" : "observed",
    );
    if (operation === "inspect_pcap_capture") {
      expect(evidence.authority).toBe("historical-reference");
      expect(evidence.subject).toMatchObject({
        local_path: path,
        identity: { sha256: target.sha256 },
      });
    }
    pcapResultSchemas[operation].parse(evidence.normalized_result);
  },
);

it("preserves pcap caller field constraints before provider execution", async () => {
  let calls = 0;
  const service = createPcapAnalysisService({
    inspectAvailability: () => Promise.reject(new Error("unused")),
    close: () => Promise.resolve(),
    execute: () => {
      calls++;
      return Promise.reject(new Error("provider must not run"));
    },
  });
  const result = await service.execute("inspect_pcap_capture", { path: "" });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [
        { path: ["path"], reason: "out_of_range", minimum: 1 },
        { path: ["path"], reason: "invalid_format", expected: "regex" },
      ],
    },
  });
  expect(calls).toBe(0);
});
