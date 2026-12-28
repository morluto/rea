import { create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { protobufDescriptorsSchema } from "../../../src/domain/managed/protobufDescriptors.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { assembly } from "../../fixtures/protobufAssembly.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

it("stops validating retained Protobuf methods when MCP cancels a summary", async () => {
  const names = Array.from(
    { length: 320 },
    (_, index) => `FixtureMethod${index}`,
  );
  const fixture = create(FileDescriptorProtoSchema, {
    name: "fixture.proto",
    package: "fixture",
    syntax: "proto3",
    messageType: [{ name: "Request" }, { name: "Response" }],
    service: [
      {
        name: "FixtureService",
        method: names.map((name) => ({
          name,
          inputType: ".fixture.Request",
          outputType: ".fixture.Response",
        })),
      },
    ],
  });
  const path = join(
    await createTestTempDirectory("rea-protobuf-summary-"),
    "Fixture.dll",
  );
  const literals = Buffer.from(toBinary(FileDescriptorProtoSchema, fixture))
    .toString("base64")
    .match(/.{1,4000}/gu);
  if (literals === null) throw new Error("Expected an encoded descriptor");
  await writeFile(path, assembly(literals));
  const { client, session } = await createApplicationMcpHarness();
  const parent = parseEvidence(
    await callStructured(client, "recover_protobuf_descriptors", {
      path,
      detail: "complete",
    }),
  );
  const report = protobufDescriptorsSchema.parse(parent.normalized_result);
  expect(
    report.descriptors[0]?.services[0]?.methods.map(({ name }) => name),
  ).toEqual(names);
  const recordIds = () =>
    session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
  const before = recordIds();
  expect(before).toContain(parent.evidence_id);
  const request = {
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  };
  const controller = new AbortController();
  const reason = new Error("cancel retained Protobuf summary");
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  const markers = new Set(names);
  const visited = new Set<string>();
  const visit = (value: unknown) => {
    if (
      !isRecord(value) ||
      typeof value.name !== "string" ||
      !markers.has(value.name)
    )
      return;
    if (visited.size === 0) {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    }
    visited.add(value.name);
  };
  const ownKeys = Reflect.ownKeys;
  const compare = vi.spyOn(Reflect, "ownKeys").mockImplementation((value) => {
    visit(value);
    return ownKeys(value);
  });
  const method =
    protobufDescriptorsSchema.shape.descriptors.element.shape.services.element
      .shape.methods.element;
  const parseMethod = method.safeParse;
  const scan = vi
    .spyOn(method, "safeParse")
    .mockImplementation((value, options) => {
      visit(value);
      return parseMethod(value, options);
    });
  const restore = () => {
    scan.mockRestore();
    compare.mockRestore();
    observed.restore();
  };
  onTestFinished(() => {
    controller.abort();
    restore();
  });

  const pending = settledCause(
    client.callTool(request, { signal: controller.signal }),
  );
  await queued.reached(pending, "Protobuf method validation");
  expect(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(new Promise<never>(() => undefined), request.name);
  restore();
  expect.soft(visited.size).toBeLessThan(names.length);
  expect(observed.replies).toEqual([]);
  expect(recordIds()).toEqual(before);
  await expect(client.ping()).resolves.toEqual({});

  const retry = parseEvidence(
    await callStructured(client, request.name, request.arguments),
  );
  expect(retry.normalized_result).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
    summary: {
      file_count: 1,
      files: [
        {
          file: "fixture.proto",
          package: "fixture",
          source: "assembly",
          message_count: 2,
          service_count: 1,
          method_count: names.length,
        },
      ],
    },
  });
});
