import { createHash } from "node:crypto";
import { expect, it } from "vitest";

import { refusedAt } from "../../tests/support/issueFacts.js";

import {
  browserNetworkBodySchema,
  browserNetworkHeadersSchema,
} from "./browserNetworkEvidence.js";

const bytes = Buffer.from([0xff, 0, 0xfe]);
const retained = {
  state: "captured",
  representation: "browser-decoded-response-bytes",
  encoding: "base64",
  content: bytes.toString("base64"),
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  media_type: null,
  redacted: false,
};

it("validates the actual retained bytes against canonical base64, count, and digest", () => {
  expect(refusedAt(browserNetworkBodySchema, retained)).toEqual([]);
  expect(
    refusedAt(browserNetworkBodySchema, {
      ...retained,
      representation: "playwright-response-body-bytes",
    }),
  ).toEqual([]);
  for (const [field, value] of [
    ["bytes", 4],
    ["sha256", "0".repeat(64)],
    ["content", `${retained.content}\n`],
  ] as const)
    expect(
      refusedAt(browserNetworkBodySchema, { ...retained, [field]: value }),
    ).toEqual([field]);
});

it("authenticates the entire body across base64 windows and a padded tail", () => {
  const bytes = Buffer.alloc(100_001, 0x41);
  bytes[48 * 1024] = 0xff;
  bytes[bytes.length - 1] = 0xfe;
  const body = {
    ...retained,
    bytes: bytes.length,
    content: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  expect(refusedAt(browserNetworkBodySchema, body)).toEqual([]);
  bytes[48 * 1024] = 0;
  expect(
    refusedAt(browserNetworkBodySchema, {
      ...body,
      content: bytes.toString("base64"),
    }),
  ).toEqual(["sha256"]);
});

it("rejects padding at a nonfinal base64 window boundary", () => {
  const first = Buffer.alloc(48 * 1024 - 1, 0x41);
  const last = Buffer.from([0x42, 0x43, 0x44]);
  expect(
    refusedAt(browserNetworkBodySchema, {
      ...retained,
      content: first.toString("base64") + last.toString("base64"),
      bytes: first.length + last.length,
      sha256: createHash("sha256").update(first).update(last).digest("hex"),
    }),
  ).toEqual(["content"]);
});

it("dispatches browser network body unavailable reasons and header states", () => {
  expect(
    refusedAt(browserNetworkBodySchema, { state: "not_requested" }),
  ).toEqual([]);
  expect(
    refusedAt(browserNetworkBodySchema, {
      state: "unavailable",
      reason: "body-size-limit",
      message: "too large",
      limit_bytes: 1024,
      observed_bytes: 2048,
    }),
  ).toEqual([]);
  expect(
    refusedAt(browserNetworkBodySchema, {
      state: "unavailable",
      reason: "body-size-limit",
      message: "missing bounds",
    }),
  ).toEqual(["limit_bytes", "observed_bytes"]);
  expect(
    refusedAt(browserNetworkHeadersSchema, {
      state: "captured",
      items: [{ name: "accept", value: "*/*", redacted: false }],
    }),
  ).toEqual([]);
  expect(
    refusedAt(browserNetworkHeadersSchema, {
      state: "unavailable",
      message: "omitted",
    }),
  ).toEqual([]);
});
