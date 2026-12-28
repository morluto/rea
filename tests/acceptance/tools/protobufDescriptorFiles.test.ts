import { create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { sha256 } from "../../support/sha256.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { webNetworkCaptureSchema } from "../../../src/domain/webNetworkCapture.js";
import {
  parseMcpToolError,
  retainedEvidenceDetailsSchema,
} from "../../fixtures/mcpToolError.js";
import {
  protobufBomDescriptor,
  protobufHar,
  protobufHarRecordCliArguments,
  protobufHarRecordMcpArguments,
  expectedProtobufDescriptorRefusal,
} from "../../fixtures/protobufCapture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const file = (
  name: string,
  messages: readonly string[],
  fields: readonly (readonly [name: string, number: number])[] = [["value", 1]],
) => ({
  name,
  package: "capture",
  syntax: "proto3",
  messageType: messages.map((message) => ({
    name: message,
    field: fields.map(([name, number]) => ({
      name,
      number,
      type: 5 as const,
      label: 1 as const,
    })),
  })),
});

cliTest(
  "refuses ambiguous descriptor files, types and fields through CLI/MCP and retains the capture",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-protobuf-ambiguous-");
    const capture = join(root, "capture.har");
    const text = protobufHar(Buffer.from([8, 1]), "application/x-protobuf");
    await writeFile(capture, text);
    const call = await cli.sharedMcpCall!();
    for (const [diagnostic, files] of [
      [
        "Conflicting file identity",
        [file("shared.proto", ["Message"]), file("shared.proto", ["Other"])],
      ],
      [
        "Duplicate fully qualified type name",
        [file("identity.proto", ["Message", "Message"])],
      ],
      [
        "Duplicate field number 1",
        [
          file(
            "number.proto",
            ["Message"],
            [
              ["a", 1],
              ["b", 1],
            ],
          ),
        ],
      ],
      [
        "Duplicate field name a",
        [
          file(
            "name.proto",
            ["Message"],
            [
              ["a", 1],
              ["a", 2],
            ],
          ),
        ],
      ],
      [
        "Invalid field number 19000",
        [file("invalid.proto", ["Message"], [["a", 19000]])],
      ],
    ] as const) {
      const bytes = toBinary(
        FileDescriptorSetSchema,
        create(FileDescriptorSetSchema, { file: [...files] }),
      );
      const descriptor = join(root, `${files[0].name}.pb`);
      await writeFile(descriptor, bytes);
      const expected = expectedProtobufDescriptorRefusal(diagnostic);
      const output = await cli.run({
        arguments: protobufHarRecordCliArguments(
          capture,
          descriptor,
          "capture.Message",
        ),
      });
      expect(output.exitCode).toBe(1);
      expect(output.json).toMatchObject(expected);
      const { error } = parseMcpToolError(
        await call(
          "inspect_web_network_capture",
          protobufHarRecordMcpArguments(capture, descriptor, "capture.Message"),
        ),
      );
      expect(error).toMatchObject(expected);
      const retained = await call("inspect_analysis_view", {
        source: retainedEvidenceDetailsSchema.parse(error.details)
          .partial_observation,
        view: { kind: "summary" },
      });
      expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
      expect(
        analysisViewResultSchema.parse(
          parseEvidence(retained.structuredContent).normalized_result,
        ),
      ).toMatchObject({
        summary: {
          artifact: { path: capture, sha256: sha256(Buffer.from(text)) },
          retained_records: 1,
          protobuf_coverage: { status: "partial", inspected_records: 0 },
        },
      });
      expect((await readFile(descriptor)).equals(bytes)).toBe(true);
    }
    expect(await readFile(capture, "utf8")).toBe(text);
  },
);

cliTest(
  "preserves protoc BOM-prefixed imports and their capture evidence through CLI/MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-protobuf-bom-imports-");
    const descriptor = join(root, "schema.pb");
    const capture = join(root, "capture.har");
    const bytes = protobufBomDescriptor();
    const text = protobufHar(
      Buffer.from("0a02080712050a036f6e65", "hex"),
      "application/x-protobuf",
    );
    await writeFile(descriptor, bytes);
    await writeFile(capture, text);
    const output = await cli.run({
      arguments: protobufHarRecordCliArguments(
        capture,
        descriptor,
        "capture.Root",
      ),
    });
    expect(output.exitCode, output.stdout + output.stderr).toBe(0);
    const evidence = parseEvidence(output.json);
    const report = webNetworkCaptureSchema.parse(evidence.normalized_result);
    expect(report.artifact).toMatchObject({
      path: capture,
      sha256: sha256(Buffer.from(text)),
    });
    expect(report.protobuf_coverage?.status).toBe("complete");
    expect(report.records[0]?.protobuf?.[0]).toMatchObject({
      schema: {
        descriptor_set_path: descriptor,
        descriptor_set_sha256: sha256(bytes),
        descriptor_set_bytes: bytes.length,
      },
      fields: [
        { schema_name: "plain", schema_type: "plain.Item" },
        { schema_name: "number", schema_value: "7" },
        { schema_name: "marked", schema_type: "marked.Item" },
        { schema_name: "text", schema_value: "one" },
      ],
    });
    const call = await cli.sharedMcpCall!();
    const response = await call(
      "inspect_web_network_capture",
      protobufHarRecordMcpArguments(capture, descriptor, "capture.Root"),
    );
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expect(parseEvidence(response.structuredContent).evidence_id).toBe(
      evidence.evidence_id,
    );
    expect((await readFile(descriptor)).equals(bytes)).toBe(true);
    expect(await readFile(capture, "utf8")).toBe(text);
  },
);
