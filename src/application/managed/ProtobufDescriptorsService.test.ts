import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { ProtobufDescriptorsService } from "./ProtobufDescriptorsService.js";
import type { ProtobufDescriptors } from "../../domain/managed/protobufDescriptors.js";

const identity = {
  id: "fixture-protobuf-descriptors",
  name: "Source-owned descriptor recovery seam",
  version: "1",
};

const report: ProtobufDescriptors = {
  artifact: { path: "/artifacts/App.dll", sha256: "a".repeat(64), bytes: 4096 },
  descriptors: [
    {
      type: "Demo.GreeterReflection",
      method_token: "0x06000001",
      source: "assembly",
      file: "greeter.proto",
      package: "demo",
      syntax: "proto3",
      dependencies: [],
      message_types: ["HelloRequest"],
      enum_types: [],
      services: [],
      bytes: 32,
      sha256: "b".repeat(64),
    },
  ],
  descriptor_set: { bytes: 34, sha256: "c".repeat(64), base64: "Cg==" },
  missing_dependencies: [],
  rejected: [],
  coverage: { status: "complete", static_constructors: 1, decode_sites: 1 },
  limitations: [],
};

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "App.dll",
    (inspect) =>
      new ProtobufDescriptorsService({
        close: async () => {},
        identity,
        inspect,
      }),
    "/artifacts/App\0.dll",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) =>
      new ProtobufDescriptorsService({
        close: async () => {},
        identity,
        inspect,
      }),
  );
  expect(evidence).toMatchObject({
    operation: "recover_protobuf_descriptors",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it("refuses a report that retains more descriptor bytes than the caller allowed", async () => {
  const service = new ProtobufDescriptorsService({
    close: async () => {},
    identity,
    inspect: async () => ({ ok: true, value: report }),
  });
  const result = await service.inspect({
    path: report.artifact.path,
    max_descriptor_bytes: 16,
  });
  expect(result.ok).toBe(false);
});
