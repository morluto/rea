import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { protobufHar } from "../../../../tests/fixtures/protobufCapture.js";
import {
  inspectWebNetworkCaptureInputSchema,
  type WebNetworkCapture,
  type WebNetworkCaptureRecord,
} from "../../../domain/webNetworkCapture.js";
import { ArtifactResourceScope } from "../../../resources/ArtifactResourceScope.js";
import { decodeHarCapture } from "../HarCapture.js";
import {
  decodeCaptureProtobuf,
  prepareCaptureProtobuf,
} from "./ProtobufCapture.js";

const message = Buffer.from("089601120568656c6c6f1a020801", "hex");

const inspect = async (
  capture: WebNetworkCapture,
): Promise<WebNetworkCapture> => {
  const input = inspectWebNetworkCaptureInputSchema.parse({
    capture_path: capture.artifact.path,
    format: capture.format,
    record_ordinals: [0],
  });
  const resources = new ArtifactResourceScope();
  try {
    const prepared = await prepareCaptureProtobuf(capture, input);
    await decodeCaptureProtobuf(capture, input, resources, prepared);
  } finally {
    await resources.close();
  }
  return capture;
};

const harCapture = (body: Buffer, mimeType: string): WebNetworkCapture => {
  const text = protobufHar(body, mimeType);
  return {
    ...decodeHarCapture(text, []),
    artifact: {
      path: "/connect.har",
      bytes: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text).digest("hex"),
    },
    format: "har",
    runtime_attribution: "unknown",
    limitations: [],
  };
};

const binary = (
  pointer: string,
  bytes: Buffer,
): WebNetworkCaptureRecord["binary_fields"][number] => ({
  pointer,
  representation: "producer-bytes",
  state: "retained",
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  content_base64: bytes.toString("base64"),
});

const proxyCapture = (contentEncoding: string): WebNetworkCapture => {
  const headers = [
    ["content-type", "application/proto"],
    ["content-encoding", contentEncoding],
  ] as const;
  const capture = harCapture(message, "application/proto");
  return {
    ...capture,
    format: "mitmproxy",
    records: [
      {
        ...capture.records[0]!,
        reported: {
          request: { headers: headers.map(() => [null, null]), content: null },
        },
        binary_fields: [
          ...headers.flatMap(([name, value], index) => [
            binary(`/request/headers/${index}/0`, Buffer.from(name)),
            binary(`/request/headers/${index}/1`, Buffer.from(value)),
          ]),
          binary("/request/content", message),
        ],
      },
    ],
  };
};

const decodedMessage = {
  content_type: "application/proto",
  framing: "raw",
  status: "complete",
  decoded_bytes: 14,
  examined_bytes: 14,
  fields: [
    { number: 1, wire_type: "varint", value: "150" },
    { number: 2, wire_type: "len", text: "hello" },
    { number: 3, wire_type: "len", offset: 10, bytes: 4 },
  ],
};

it("decodes a Connect unary response from its HAR media type", async () => {
  const report = await inspect(harCapture(message, "application/proto"));
  expect(report.records[0]?.protobuf).toMatchObject([
    { ...decodedMessage, pointer: "/response/content/text" },
  ]);
  expect(report.protobuf_coverage).toEqual({
    status: "complete",
    selected_records: 1,
    inspected_records: 1,
  });
});

it("decodes a Connect unary request sent with identity coding", async () => {
  const report = await inspect(proxyCapture("identity"));
  expect(report.records[0]?.protobuf).toMatchObject([
    { ...decodedMessage, pointer: "/request/content" },
  ]);
  expect(report.protobuf_coverage?.status).toBe("complete");
});

it("reports a compressed Connect unary request as partial", async () => {
  const report = await inspect(proxyCapture("gzip"));
  expect(report.records[0]?.protobuf).toBeUndefined();
  expect(report.records[0]?.limitations).toContainEqual(
    expect.stringContaining("content/transfer coding is encoded or unknown"),
  );
  expect(report.protobuf_coverage?.status).toBe("partial");
});

it("leaves a Connect unary JSON error undecoded", async () => {
  const report = await inspect(
    harCapture(Buffer.from('{"code":"not_found"}'), "application/json"),
  );
  expect(report.records[0]?.protobuf).toBeUndefined();
  expect(report.protobuf_coverage?.status).toBe("complete");
});
