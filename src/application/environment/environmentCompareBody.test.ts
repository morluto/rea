import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  analysisViewCaptureEvidence,
  environmentManifestCaptureFixture,
} from "../../../tests/fixtures/analysisView.js";
import {
  environmentServeSource,
  environmentStateServeFixture,
} from "../../../tests/fixtures/environmentServe.js";
import { compareEnvironment } from "./environmentCompare.js";
import { requestBody } from "./environmentCompareProbe.js";
import { REPLAY_BODY_LIMIT_BYTES } from "./environmentSource.js";

const responseCapture = (
  text: string,
  base64?: string,
  mimeType = "application/octet-stream",
  status = 200,
): ReturnType<typeof analysisViewCaptureEvidence> => {
  const capture = environmentManifestCaptureFixture([
    {
      startedDateTime: "2026-10-17T18:00:00.000Z",
      request: { method: "GET", url: "http://app.example/api/blob" },
      response: {
        status,
        content: {
          mimeType,
          text,
          ...(base64 === undefined ? {} : { encoding: "base64" }),
        },
      },
    },
  ]);
  if (base64 !== undefined) {
    const bytes = Buffer.from(base64, "base64");
    capture.records[0]!.binary_fields = [
      {
        pointer: "/response/content/text",
        representation: "har-base64-content",
        state: "retained",
        content_base64: base64,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    ];
  }
  return analysisViewCaptureEvidence(capture);
};

const compare = async (
  recorded: ReturnType<typeof analysisViewCaptureEvidence>,
  ...probes: ReturnType<typeof analysisViewCaptureEvidence>[]
) => {
  const fixture = environmentStateServeFixture(recorded);
  const report = await compareEnvironment({
    source: environmentServeSource(fixture),
    captureValue: recorded,
    probes: probes.map((value, index) => ({ label: String(index), value })),
    operation: "environment-compare",
  });
  if (!report.ok) throw report.error;
  return report.value;
};

describe("environment comparison response representation", () => {
  it("distinguishes binary bytes from their spelling but accepts matching bytes", async () => {
    const binary = responseCapture("/w==", "/w==");
    const result = await compare(binary, responseCapture("/w=="), binary);
    expect(result.probes.map((probe) => probe.results[0])).toMatchObject([
      { equal: false, categories: ["value"] },
      { equal: true, categories: [] },
    ]);
  });

  it("compares valid UTF-8 base64 as text", async () => {
    const result = await compare(
      responseCapture("aGVsbG8=", "aGVsbG8="),
      responseCapture("hello"),
    );
    expect(result.probes[0]?.results[0]?.equal).toBe(true);
  });

  it.each(["binary", "text"])(
    "compares oversized %s by status alone across probes",
    async (representation) => {
      const binary = representation === "binary";
      const text = binary
        ? Buffer.alloc(REPLAY_BODY_LIMIT_BYTES + 8, 0xff).toString("base64")
        : "é".repeat(REPLAY_BODY_LIMIT_BYTES / 2 + 4);
      const probe = (status: number) =>
        responseCapture(
          text,
          binary ? text : undefined,
          binary ? "application/octet-stream" : "text/plain",
          status,
        );
      const result = await compare(
        responseCapture("different recorded body"),
        probe(200),
        probe(503),
      );
      const normalised = { large_bodies: 1, unobserved_bodies: 0 };
      expect(result.probes).toMatchObject([
        {
          steps: 1,
          equal: 1,
          normalised,
          results: [
            {
              live_status: 200,
              env_status: 200,
              equal: true,
              categories: [],
              differences: [],
            },
          ],
        },
        {
          steps: 1,
          equal: 0,
          normalised,
          results: [
            {
              live_status: 503,
              env_status: 200,
              equal: false,
              categories: ["status"],
              differences: [
                { category: "status", pointer: "", live: "503", env: "200" },
              ],
            },
          ],
        },
      ]);
      expect(result.summary).toMatchObject({
        steps: 2,
        equal: 1,
        categories: { status: 1, value: 0 },
        normalised: { large_bodies: 2, unobserved_bodies: 0 },
      });
    },
  );

  it("does not conflate a JSON string value with identical plain text", async () => {
    const json = responseCapture('"hello"', undefined, "application/json");
    const text = responseCapture("hello");
    expect((await compare(json, text)).probes[0]?.results[0]?.equal).toBe(
      false,
    );
  });
});

it.each([
  { mimeType: " TEXT/PLAIN ; charset=utf-8", expected: { value: 1 } },
  { mimeType: "application/problem+json", expected: { value: 1 } },
  { mimeType: "text/problem+json", expected: '{"value":1}' },
])(
  "reads probe request arguments independently of body-size and parameter admission: $mimeType",
  ({ mimeType, expected }) => {
    const capture = environmentManifestCaptureFixture([
      {
        request: {
          method: "POST",
          url: "http://app.example/api/value",
          bodySize: "not-a-size",
          postData: { mimeType, text: '{"value":1}', params: 7 },
        },
      },
    ]);
    expect(requestBody(capture.records[0]!)).toEqual(expected);
  },
);

it.each([
  ["null", null],
  ["false", false],
  ["0", 0],
  ['""', ""],
  ["not-json", "not-json"],
] as const)(
  "preserves the recorded request JSON value %s",
  (text, expected) => {
    const capture = environmentManifestCaptureFixture([
      {
        request: {
          method: "POST",
          url: "http://app.example/api/value",
          postData: { mimeType: "application/json", text },
        },
      },
    ]);
    expect(requestBody(capture.records[0]!)).toEqual(expected);
  },
);
