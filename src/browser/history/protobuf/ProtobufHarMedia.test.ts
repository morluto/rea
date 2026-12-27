import { createHash } from "node:crypto";
import { expect, it } from "vitest";

import {
  protobufFrame,
  protobufHar,
} from "../../../../tests/fixtures/protobufCapture.js";
import {
  inspectWebNetworkCaptureInputSchema,
  type WebNetworkCapture,
} from "../../../domain/webNetworkCapture.js";
import { ArtifactResourceScope } from "../../../resources/ArtifactResourceScope.js";
import { decodeHarCapture } from "../HarCapture.js";
import {
  decodeCaptureProtobuf,
  prepareCaptureProtobuf,
} from "./ProtobufCapture.js";

const inspect = async (
  text: string,
  options: {
    readonly records?: readonly number[];
    readonly protobuf?: object;
    readonly sensitive?: readonly string[];
  } = {},
): Promise<WebNetworkCapture> => {
  const sensitive = options.sensitive ?? [];
  const capture: WebNetworkCapture = {
    ...decodeHarCapture(text, sensitive),
    artifact: {
      path: "/capture.har",
      bytes: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text).digest("hex"),
    },
    format: "har",
    runtime_attribution: "unknown",
    limitations: [],
  };
  const input = inspectWebNetworkCaptureInputSchema.parse({
    capture_path: capture.artifact.path,
    format: "har",
    record_ordinals: options.records ?? [0],
    sensitive_values: sensitive,
    ...(options.protobuf && { protobuf: options.protobuf }),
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

const body = Buffer.from([8, 1]);
const bodySha = createHash("sha256").update(body).digest("hex");
const hiddenMime = "application/json;type=excluded-declaration";
const automaticProfiles = [
  ['application/protobuf;encoding="binary', "malformed media-type parameters"],
  [
    "application/protobuf;encoding=binary;encoding=json",
    "conflicting encoding parameters",
  ],
  ['Application/Protobuf;ENCODING="b\\inary";type="name;=value"', undefined],
] as const;

it("admits complete MIME facts without repairing malformed protobuf parameters", async () => {
  for (const [mime, problem] of automaticProfiles) {
    const report = await inspect(protobufHar(body, mime));
    expect(report.protobuf_coverage).toEqual({
      status: problem === undefined ? "complete" : "partial",
      selected_records: 1,
      inspected_records: 1,
    });
    if (problem === undefined)
      expect(report.records[0]?.protobuf?.[0]).toMatchObject({
        content_type: mime,
        framing: "raw",
        status: "complete",
        fields: [{ number: 1, value: "1" }],
      });
    else {
      expect(report.records[0]?.protobuf).toBeUndefined();
      expect(report.records[0]?.limitations).toContainEqual(
        expect.stringContaining(problem),
      );
    }
    expect(report.records[0]?.reported).toMatchObject({
      response: {
        content: { mimeType: mime, text: body.toString("base64") },
      },
    });
    expect(report.records[0]?.binary_fields).toContainEqual(
      expect.objectContaining({
        pointer: "/response/content/text",
        state: "retained",
        content_base64: body.toString("base64"),
        bytes: 2,
        sha256: bodySha,
      }),
    );
  }
});

it("keeps an excluded HAR MIME unknown beside a visible contradictory header", async () => {
  const original = protobufHar(
    body,
    hiddenMime,
    [],
    [{ name: "Content-Type", value: "application/protobuf" }],
  );
  for (const framing of ["auto", "raw"] as const) {
    const report = await inspect(original, {
      protobuf: { framing },
      sensitive: ["excluded-declaration"],
    });
    expect(report.records[0]?.reported).toMatchObject({
      response: {
        headers: [{ name: "Content-Type", value: "application/protobuf" }],
        content: { mimeType: null },
      },
    });
    expect(report.records[0]?.binary_fields).toContainEqual(
      expect.objectContaining({
        state: "retained",
        bytes: 2,
        sha256: bodySha,
      }),
    );
    if (framing === "auto") {
      expect(report.protobuf_coverage?.status).toBe("partial");
      expect(report.records[0]?.protobuf).toBeUndefined();
      expect(report.records[0]?.limitations).toContainEqual(
        expect.stringContaining(
          "MIME metadata is excluded, conflicting or unavailable",
        ),
      );
    } else {
      expect(report.protobuf_coverage?.status).toBe("complete");
      expect(report.records[0]?.protobuf?.[0]).toMatchObject({
        content_type: null,
        framing: "raw",
        fields: [{ number: 1, value: "1" }],
      });
    }
  }
});

it("sanitizes visible HAR transport credentials independently of MIME interpretation", async () => {
  const trailer = protobufFrame(
    Buffer.from("authorization: Bearer fixture-only\r\n"),
    128,
  );
  const transport = { name: "Content-Type", value: "application/grpc-web" };
  const raw = { name: "Content-Type", value: "application/protobuf" };
  const archive = JSON.parse(
    protobufHar(trailer, hiddenMime, [trailer, trailer, body], [transport]),
  ) as {
    log: {
      entries: {
        response: {
          content: { mimeType: string };
          headers: { name: string; value: string }[];
        };
      }[];
    };
  };
  for (const entry of archive.log.entries.slice(1))
    entry.response.content.mimeType = raw.value;
  archive.log.entries[2]!.response.headers.unshift(raw);
  const original = JSON.stringify(archive);
  for (const protobuf of [
    { framing: "auto", body_pointers: ["/response/content/text"] },
    { framing: "raw" },
    { body_pointers: [] },
  ]) {
    const selected = protobuf.body_pointers?.length !== 0;
    const report = await inspect(original, {
      records: [0, 1, 2, 3],
      protobuf,
      sensitive: ["excluded-declaration"],
    });
    expect(report.protobuf_coverage).toEqual({
      status: selected ? "partial" : "complete",
      selected_records: 4,
      inspected_records: 4,
    });
    expect(report.records.map((record) => record.ordinal)).toEqual([
      0, 1, 2, 3,
    ]);
    for (const [ordinal, record] of report.records.slice(0, 3).entries()) {
      expect(
        record.protobuf,
        `record ${ordinal} (${protobuf.framing ?? "unselected"})`,
      ).toBeUndefined();
      expect(record.reported).toMatchObject({
        response: {
          headers: archive.log.entries[ordinal]!.response.headers,
          content: { mimeType: ordinal === 0 ? null : raw.value, text: null },
        },
      });
      expect(record.binary_fields).toContainEqual(
        expect.objectContaining({
          pointer: "/response/content/text",
          state: "redacted",
          content_base64: null,
          sha256: null,
        }),
      );
      expect(record.redactions).toContainEqual({
        pointer: "/response/content/text",
        reason: "transport-credential",
      });
    }
    if (selected)
      expect(report.records[3]?.protobuf?.[0]).toMatchObject({
        content_type: raw.value,
        framing: "raw",
        fields: [{ number: 1, value: "1" }],
      });
    else expect(report.records[3]?.protobuf).toBeUndefined();
    expect(report.records[3]?.binary_fields).toContainEqual(
      expect.objectContaining({
        pointer: "/response/content/text",
        state: "retained",
        content_base64: body.toString("base64"),
        sha256: bodySha,
      }),
    );
  }
});

it("retains caller-selected raw interpretation and the invalid recorded MIME", async () => {
  const mime = 'application/protobuf;encoding="binary';
  const report = await inspect(protobufHar(body, mime), {
    protobuf: { framing: "raw" },
  });
  expect(report.protobuf_coverage?.status).toBe("complete");
  expect(report.records[0]?.protobuf?.[0]).toMatchObject({
    content_type: mime,
    framing: "raw",
    fields: [{ number: 1, value: "1" }],
  });
  expect(report.records[0]?.limitations).toContainEqual(
    expect.stringContaining("invalid MIME declaration"),
  );
});
