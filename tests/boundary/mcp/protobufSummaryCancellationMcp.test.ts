import { create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { protobufDescriptorsSchema } from "../../../src/domain/managed/protobufDescriptors.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { assembly } from "../../fixtures/protobufAssembly.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import {
  cancelledViewScan,
  watchOwnKeys,
  watchSafeParse,
} from "../../support/mcp/cancelledViewScan.js";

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
  const markers = new Set(names);
  const methodName = (value: unknown) =>
    isRecord(value) && typeof value.name === "string" && markers.has(value.name)
      ? value.name
      : undefined;
  const retry = await cancelledViewScan({
    client,
    session,
    parent,
    total: names.length,
    watch: (visit) => [
      watchOwnKeys(methodName, visit),
      watchSafeParse(
        protobufDescriptorsSchema.shape.descriptors.element.shape.services
          .element.shape.methods.element,
        methodName,
        visit,
      ),
    ],
  });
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
