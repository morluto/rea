import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  analysisViewCaptureEvidence,
  environmentManifestCaptureFixture,
} from "../../../tests/fixtures/analysisView.js";
import { environmentServeSource } from "../../../tests/fixtures/environmentServe.js";

import { inspectAnalysisView } from "../analysisView/AnalysisViewService.js";
import {
  REPLAY_BODY_LIMIT_BYTES,
  type EnvironmentSource,
} from "./environmentSource.js";
import { replayEnvironmentTool } from "./environmentReplay.js";

const source = environmentServeSource();

const users = (from: EnvironmentSource) =>
  from.manifest.tools.find((entry) => entry.name === "get_users_by_id")!;
const userTool = users(source);
const replay = (from: EnvironmentSource) => {
  const result = replayEnvironmentTool(from, users(from), { id: "2" });
  if (!result.ok) throw result.error;
  return result.value;
};
const userOrdinal = userTool.record_ordinals[0]!;
const userExchange = source.exchanges.get(userOrdinal)!;
const singleExchangeSource = (
  bodyText: string | null,
  contentType: string | null,
): EnvironmentSource => ({
  ...source,
  exchanges: new Map([
    [userOrdinal, { ...userExchange, contentType, bodyText }],
  ]),
});
const replayBody = (
  text: string | null,
  type: string | null = "application/json",
) => replay(singleExchangeSource(text, type));

const base64Source = async (bytes: Buffer): Promise<EnvironmentSource> => {
  const encoded = bytes.toString("base64");
  const capture = environmentManifestCaptureFixture([
    {
      request: { method: "GET", url: "http://grafana.example/api/users/2" },
      response: {
        status: 200,
        content: {
          mimeType: "application/json",
          text: encoded,
          encoding: "base64",
        },
      },
    },
  ]);
  const record = capture.records[0];
  if (record === undefined) throw new Error("Fixture lacks /api/users/2");
  record.binary_fields = [
    {
      pointer: "/response/content/text",
      representation: "har-base64-content",
      state: "retained",
      content_base64: encoded,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  ];
  const evidence = analysisViewCaptureEvidence(capture);
  const manifest = await inspectAnalysisView({
    source: { kind: "inline", evidence },
    view: { kind: "environment-manifest" },
  });
  if (!manifest.ok) throw manifest.error;
  return environmentServeSource({
    manifest: manifest.value,
    capture: evidence,
  });
};

describe("replayEnvironmentTool bodies", () => {
  it("reports a response whose body the capture did not retain instead of passing off null as recorded", () => {
    const result = replayBody(null, "application/json");
    expect(result.body).toBeNull();
    expect(result.replay).toMatchObject({
      body_recorded: false,
      truncated: false,
    });
  });

  it("returns text for non-JSON content types and for JSON-like content that does not parse", () => {
    expect(replayBody("<p>", "text/html")).toMatchObject({
      body: "<p>",
      content_type: "text/html",
    });
    expect(
      replayBody("{not json", "application/json; charset=utf-8").body,
    ).toBe("{not json");
    expect(replayBody('{"ok":true}', "application/vnd.api+json").body).toEqual({
      ok: true,
    });
    expect(replayBody(null, null)).toMatchObject({
      body: null,
      content_type: null,
    });
  });

  it("truncates bodies over 256 KiB at a UTF-8 boundary and flags them", () => {
    const prefix = "a" + "é".repeat(REPLAY_BODY_LIMIT_BYTES / 2 - 1);
    expect(replayBody(prefix + "é", "application/json")).toMatchObject({
      body: prefix,
      replay: { truncated: true },
    });
    const exact = "x".repeat(REPLAY_BODY_LIMIT_BYTES);
    expect(replayBody(exact, "text/plain")).toMatchObject({
      body: exact,
      replay: { truncated: false },
    });
  });

  it("decodes retained HAR base64 bytes that are UTF-8 and keeps other bytes as base64", async () => {
    const decoded = await base64Source(
      Buffer.from('{"login":"decoded"}', "utf8"),
    );
    expect(replay(decoded)).toMatchObject({
      body: { login: "decoded" },
      replay: { body_encoding: "utf-8" },
    });
    const binary = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
    expect(replay(await base64Source(binary))).toMatchObject({
      body: binary.toString("base64"),
      replay: { body_encoding: "base64", body_recorded: true },
    });
    expect(
      replay(await base64Source(Buffer.from([0xef, 0xbb, 0xbf, 0x41]))).body,
    ).toBe("\uFEFFA");
  });

  it("decodes only the replayable prefix of a large retained base64 body and flags it truncated", async () => {
    for (const [fill, encoding, size] of [
      [0x61, "utf-8", REPLAY_BODY_LIMIT_BYTES + 1],
      [0xff, "base64", REPLAY_BODY_LIMIT_BYTES + 1],
      [0x61, "utf-8", REPLAY_BODY_LIMIT_BYTES * 2],
      [0xff, "base64", REPLAY_BODY_LIMIT_BYTES * 2],
    ] as const) {
      const large = Buffer.alloc(size, fill);
      const retained = await base64Source(large);
      if (size === REPLAY_BODY_LIMIT_BYTES * 2) {
        const exchange = retained.exchanges.get(0);
        expect(exchange?.bodyCut).toBe(true);
        expect(exchange?.bodyText?.length).toBeLessThan(size);
      }
      const result = replay(retained);
      expect(result.replay).toMatchObject({
        truncated: true,
        body_encoding: encoding,
      });

      const expected = large.subarray(
        0,
        encoding === "base64"
          ? Math.floor(REPLAY_BODY_LIMIT_BYTES / 3) * 3
          : REPLAY_BODY_LIMIT_BYTES,
      );
      expect(result.body).toBe(
        expected.toString(encoding === "base64" ? "base64" : "utf8"),
      );
    }
    const exact = Buffer.alloc(REPLAY_BODY_LIMIT_BYTES, 0xff);
    expect(replay(await base64Source(exact))).toMatchObject({
      body: exact.toString("base64"),
      replay: { truncated: false, body_encoding: "base64" },
    });
  });
});

it("bounds content-type display without changing body interpretation or retained source", () => {
  const contentType = `${" ".repeat(1024)}application/json; charset=UTF-8`;
  const from = singleExchangeSource('{"value":1}', contentType);
  const result = replayEnvironmentTool(from, userTool, { id: "2" });
  if (!result.ok) throw result.error;
  expect(result.value.body).toEqual({ value: 1 });
  expect(result.value.content_type).toBe(" ".repeat(1024));
  expect(result.value.replay.content_type_truncated).toBe(true);
  expect(from.exchanges.get(userOrdinal)?.contentType).toBe(contentType);
});

describe("replay JSON value fidelity", () => {
  it.each([
    '{"id":9007199254740993}',
    '{"id":9007199254740993.0}',
    '{"id":9.007199254740993e15}',
    '{"id":1e20}',
    '[{"id":18446744073709551615}]',
    '{"value":0.100000000000000005}',
    '{"value":1e-1000}',
    '{"value":-0}',
  ])(
    "retains numeric JSON as text when conversion loses its value: %s",
    (text) => {
      expect(replayBody(text)).toMatchObject({
        body: text,
        replay: {
          truncated: false,
          body_recorded: true,
          body_encoding: "utf-8",
        },
      });
    },
  );

  it("still parses equivalent ordinary numeric spellings", () => {
    const text = '{"integer":1.0,"exponent":1e3,"fraction":0.1}';
    expect(replayBody(text).body).toEqual({
      integer: 1,
      exponent: 1000,
      fraction: 0.1,
    });
  });

  it("retains own prototype-named JSON properties", () => {
    const text = '{"__proto__":{"retained":true},"constructor":1}';
    const result = replayBody(text);
    expect(JSON.stringify(result.body)).toBe(text);
  });
});
